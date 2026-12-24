"""Local-only prod-kumiro D1 evidence and first-owner planner. No HTTP, credentials or apply mode."""
import argparse
import hashlib
import json
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

import d1_preflight as d1

ROOT = Path(__file__).resolve().parents[1]
TARGET_KEYS = {"environment", "worker", "accountId", "databaseId", "databaseName", "zoneId"}
PLAN_KEYS = TARGET_KEYS | {"repositorySha", "schemaDigest", "orgName", "ownerDisplayName",
                           "issuer", "subject", "email", "adminAudience", "approvalRef", "expiresAt"}
QUEUES = {"kumiro-prod-domain-events", "kumiro-prod-agent-delivery", "kumiro-prod-dead-letter"}


def require(ok, label):
    if not ok:
        raise ValueError(label)


def ishex(s, n):
    return isinstance(s, str) and bool(re.fullmatch(r"[a-f0-9]{%d}" % n, s)) and len(set(s)) > 1


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def names_from_brand():
    # Read inert literals only; refuse changed/ambiguous source rather than executing project code.
    src = (ROOT / "packages/domain/src/brand.ts").read_text()
    block = re.findall(r'"prod-kumiro"\s*:\s*\{([^{}]*)\}', src)
    require(len(block) == 1, "BRAND_SCHEMA")
    urls = dict(re.findall(r'(SITE_URL|API_URL):\s*"([^"]+)"', block[0]))
    site, api = (urlsplit(urls[k]) for k in ("SITE_URL", "API_URL"))
    require(site.scheme == api.scheme == "https" and api.hostname == "api." + site.hostname, "BRAND_TARGET")
    return site.hostname, api.hostname


def check_target(t, cfg, facts):
    require(isinstance(t, dict) and set(t) == TARGET_KEYS and all(isinstance(v, str) for v in t.values()), "TARGET_SHAPE")
    require((t["environment"], t["worker"], t["databaseName"]) == ("prod-kumiro", "kumiro-api", "kumiro-prod-db"), "TARGET_NAME")
    require(ishex(t["accountId"], 32) and ishex(t["zoneId"], 32) and t["accountId"] != t["zoneId"], "TARGET_IDS")
    dbid = t["databaseId"]
    require(re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", dbid)
            and not dbid.startswith("00000000") and dbid not in (d1.PINNED_STAGING_D1, d1.PINNED_PUBLIC_D1), "PROTECTED_DATABASE")
    zone, api = names_from_brand()
    expected = {"accountId": t["accountId"], "zoneId": t["zoneId"], "zoneName": zone,
                "databaseId": dbid, "databaseName": "kumiro-prod-db", "worker": "kumiro-api"}
    require(facts == expected, "INDEPENDENT_TARGET_EVIDENCE")
    require(cfg.get("name") == t["worker"] and cfg.get("workers_dev") is False and
            cfg.get("preview_urls") is False and cfg.get("vars", {}).get("ENV") == "prod-kumiro", "CONFIG_SCOPE")
    account = cfg.get("account_id")
    require(account is None or account == t["accountId"] or d1.is_placeholder(account), "CONFIG_ACCOUNT")
    dbs = cfg.get("d1_databases") or []
    require(len(dbs) == 1 and dbs[0].get("binding") == "DB" and dbs[0].get("database_name") == t["databaseName"]
            and dbs[0].get("database_id") == dbid and not dbs[0].get("preview_database_id"), "CONFIG_DATABASE")
    routes = cfg.get("routes", [])
    require(not cfg.get("route") and isinstance(routes, list) and all(
        r.get("pattern") == api and r.get("custom_domain") is True and
        r.get("zone_name", zone) == zone and r.get("zone_id", t["zoneId"]) == t["zoneId"]
        for r in routes), "CONFIG_ROUTES")
    buckets = cfg.get("r2_buckets", [])
    require(len(buckets) == 1 and buckets[0].get("binding") == "ARTIFACTS" and
            buckets[0].get("bucket_name") == "kumiro-prod-artifacts" and not buckets[0].get("preview_bucket_name"), "CONFIG_R2")
    for kind in ("producers", "consumers"):
        group = cfg.get("queues", {}).get(kind, [])
        require(len(group) == len(QUEUES) and {b.get("queue") for b in group} == QUEUES and
                all(b.get("dead_letter_queue", "kumiro-prod-dead-letter") == "kumiro-prod-dead-letter" for b in group), "CONFIG_QUEUES")
    expected_producers = {"DOMAIN_EVENTS":"kumiro-prod-domain-events","AGENT_DELIVERY":"kumiro-prod-agent-delivery","DEAD_LETTER":"kumiro-prod-dead-letter"}
    require({b.get("binding"):b.get("queue") for b in cfg["queues"]["producers"]} == expected_producers, "CONFIG_QUEUE_BINDINGS")
    do = cfg.get("durable_objects", {}).get("bindings", [])
    require({b.get("class_name") for b in do} == {"OrganizationDO", "RoomDO", "AgentDO", "TaskDO", "ArtifactDO"}
            and all(b.get("script_name", "kumiro-api") == "kumiro-api" and not b.get("environment") for b in do), "CONFIG_DO")
    require(len(do) == 5 and all(b.get("name") == b["class_name"][:-2].upper() for b in do), "CONFIG_DO_BINDINGS")
    workflows = cfg.get("workflows", [])
    expected_workflows = {
        ("PRODUCTION_TASK", "kumiro-prod-production-task", "ProductionTaskWorkflow"),
        ("AGENT_TURN", "kumiro-prod-agent-turn", "AgentTurnWorkflow"),
    }
    require(
        len(workflows) == len(expected_workflows)
        and {
            (item.get("binding"), item.get("name"), item.get("class_name")) for item in workflows
        }
        == expected_workflows
        and all(
            item.get("script_name", "kumiro-api") == "kumiro-api" and not item.get("environment")
            for item in workflows
        ),
        "CONFIG_WORKFLOW",
    )
    require(not any(k.startswith("STAGING_") or k in ("LOCAL_PRODUCT_FIXTURE", "BOOTSTRAP_LOCAL_HARNESS",
                "TEST_MIGRATIONS") for k in cfg["vars"]), "CONFIG_STAGING_OR_LOCAL")


def preflight(target, cfg, evidence, manifest, directory):
    check_target(target, cfg, evidence["identity"])
    plan_gate, files = d1.check_plan(directory, manifest)
    require(plan_gate["status"] == "PASS", "MIGRATION_MANIFEST")
    names = [p.name for p in files]
    require("0023_kumiro_platform.sql" in names, "PLATFORM_MIGRATION_MISSING")
    for key in ("schema", "foreign_keys", "ledger"):
        item = evidence[key]
        envelope = item if isinstance(item, list) else [item]
        for row in envelope:
            require(isinstance(row, dict) and ("success" not in row or row["success"] is True), "FAILED_READ_EVIDENCE")
    schema = d1.rows_of(evidence["schema"])
    gate, applied = d1.check_ledger(names, evidence, schema)
    require(gate["status"] == "PASS" and applied is not None, "MIGRATION_LEDGER")
    require(d1.fingerprint(d1.schema_entries(schema)) == d1.expected_fingerprints(files)[len(applied)], "SCHEMA_DRIFT")
    require(d1.rows_of(evidence["foreign_keys"]) == [], "FOREIGN_KEY_FAILURE")
    return {"mode": "OFFLINE_EVIDENCE_ONLY", "remoteWrites": 0, "applyAuthorized": False,
            "schemaDigest": sha([[m["name"], m["sha256"]] for m in manifest["migrations"]]),
            "applied": len(applied), "pending": names[len(applied):]}


def plan_report(plan, target, evidence, pre, now):
    require(set(plan) == PLAN_KEYS and all(isinstance(v, str) for v in plan.values()), "PLAN_SHAPE")
    require(all(plan[k] == target[k] for k in TARGET_KEYS), "PLAN_TARGET")
    require(not pre["pending"] and plan["schemaDigest"] == pre["schemaDigest"], "MIGRATIONS_INCOMPLETE")
    state = evidence["firstState"]
    require(isinstance(state, dict) and set(state) == {"human_users", "human_identities", "organizations", "platform_admins"}
            and all(type(n) is int and n == 0 for n in state.values()), "NOT_EMPTY")
    require(ishex(plan["repositorySha"], 40) and ishex(plan["adminAudience"], 64), "RELEASE_OR_AUD")
    require(re.fullmatch(r"https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com", plan["issuer"]), "ISSUER")
    require(re.fullmatch(r"[A-Za-z0-9:_@.-]{1,128}", plan["subject"])
            and re.fullmatch(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}", plan["email"])
            and len(plan["email"]) <= 254, "IDENTITY")
    require(re.fullmatch(r"[A-Za-z0-9:._-]{8,80}", plan["approvalRef"]), "APPROVAL_REF")
    require(re.fullmatch(r"[0-9]{10}", plan["expiresAt"]) and now < int(plan["expiresAt"]) <= now + 1800, "EXPIRY")
    for key in ("ownerDisplayName", "orgName"):
        val = plan[key]
        require(1 <= len(val) <= 80 and re.fullmatch(r"[ -~]+", val) and val.strip() == val, "DISPLAY_OR_ORG")
    digest = sha(plan)
    # Fixed SQL template; the only interpolated data is a validated UUID and a SHA-256 digest.
    sql = ("INSERT INTO platform_audit(id,actor,action,target,reason,created_at,idem,payload_hash) VALUES("
           f"'kumiro-receipt-{digest}','release-operator','first-owner.approved','{target['databaseId']}',"
           f"'owner-verified new D1',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'{digest}','{digest}');")
    return {**pre, "mode": "OFFLINE_PLAN_ONLY", "planDigest": digest, "receiptSqlForOwnerReview": sql}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("mode", choices=["preflight", "plan"])
    ap.add_argument("--config", required=True, type=Path)
    ap.add_argument("--target", required=True, type=Path)
    ap.add_argument("--evidence-dir", required=True, type=Path)
    ap.add_argument("--plan", type=Path)
    args = ap.parse_args(argv)
    try:
        read = lambda path: json.loads(path.read_text(encoding="utf-8"))
        evidence = {k: read(args.evidence_dir / (k + ".json")) for k in ("identity", "ledger", "schema", "foreign_keys")}
        target = read(args.target)
        report = preflight(target, d1.load_jsonc(args.config), evidence, read(d1.MANIFEST), d1.MIGRATIONS_DIR)
        if args.mode == "plan":
            require(args.plan is not None, "PLAN_REQUIRED")
            evidence["firstState"] = read(args.evidence_dir / "firstState.json")
            report = plan_report(read(args.plan), target, evidence, report, int(time.time()))
        print(json.dumps({"result": "PASS", **report}, sort_keys=True))
        return 0
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, d1.sqlite3.Error) as exc:
        reason = str(exc) if type(exc) is ValueError and re.fullmatch("[A-Z_]+", str(exc)) else "INVALID_EVIDENCE"
        print(json.dumps({"result": "FAIL", "reason": reason, "remoteWrites": 0, "applyAuthorized": False}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
