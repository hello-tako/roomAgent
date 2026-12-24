#!/usr/bin/env python3
"""Capture read-only Cloudflare D1 preflight evidence for a release workflow.

This helper never applies migrations, deploys Workers, or restores a database. It
only runs Wrangler identity/info/SELECT/PRAGMA/Time Travel-info commands when an
operator explicitly invokes it. The offline tests use a fake command runner.
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import d1_preflight as preflight  # noqa: E402

SCHEMA_QUERY = "SELECT type, name, tbl_name, sql FROM sqlite_master"
LEDGER_QUERY = "SELECT id, name FROM d1_migrations ORDER BY id"
FOREIGN_KEY_QUERY = "PRAGMA foreign_key_check"


def iter_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for child in value.values():
            yield from iter_strings(child)
    elif isinstance(value, list):
        for child in value:
            yield from iter_strings(child)


def find_database_info(value):
    if isinstance(value, dict):
        if isinstance(value.get("uuid"), str) and isinstance(value.get("name"), str):
            return value
        for child in value.values():
            found = find_database_info(child)
            if found is not None:
                return found
    elif isinstance(value, list):
        for child in value:
            found = find_database_info(child)
            if found is not None:
                return found
    return None


def find_bookmark(value):
    accepted = {"bookmark", "bookmarkid", "currentbookmark", "currenttimetravelbookmark", "timetravelbookmark"}
    if isinstance(value, dict):
        for key, child in value.items():
            normalized = re.sub(r"[^a-z]", "", str(key).lower())
            if normalized in accepted and isinstance(child, str) and child.strip():
                return child.strip()
        for child in value.values():
            found = find_bookmark(child)
            if found is not None:
                return found
    elif isinstance(value, list):
        for child in value:
            found = find_bookmark(child)
            if found is not None:
                return found
    return None


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    payload = json.dumps(value, indent=2, sort_keys=True) + "\n"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)
    os.chmod(path, 0o600)


def capture_evidence(target, config_path, evidence_dir, bookmark_out, runner=subprocess.run):
    environment = target.get("environment")
    if environment not in {"staging", "production"}:
        raise ValueError("TARGET_ENVIRONMENT_INVALID")
    account_id = target.get("account_id")
    database_id = target.get("database_id")
    database_name = target.get("database_name")
    if not isinstance(account_id, str) or not preflight.ACCOUNT_ID.fullmatch(account_id):
        raise ValueError("TARGET_ACCOUNT_ID_INVALID")
    if not isinstance(database_id, str) or not preflight.DATABASE_ID.fullmatch(database_id):
        raise ValueError("TARGET_DATABASE_ID_INVALID")
    if not isinstance(database_name, str) or not database_name.strip():
        raise ValueError("TARGET_DATABASE_NAME_INVALID")

    config_path = Path(config_path).resolve()
    evidence_dir = Path(evidence_dir)
    if evidence_dir.exists() and any(evidence_dir.iterdir()):
        raise ValueError("EVIDENCE_DIR_NOT_EMPTY")
    if Path(bookmark_out).exists():
        raise ValueError("BOOKMARK_OUTPUT_EXISTS")
    env = os.environ.copy()
    env["WRANGLER_SEND_METRICS"] = "false"

    def run_json(*args):
        command = [
            "pnpm",
            "--filter",
            "@ai-company/api",
            "exec",
            "wrangler",
            *args,
            "--config",
            str(config_path),
        ]
        completed = runner(
            command,
            cwd=ROOT,
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
        try:
            return json.loads(completed.stdout)
        except (TypeError, json.JSONDecodeError) as error:
            raise ValueError("WRANGLER_JSON_OUTPUT_INVALID") from error

    identity = run_json("whoami", "--account", account_id, "--json")
    if account_id not in set(iter_strings(identity)):
        raise ValueError("AUTHENTICATED_ACCOUNT_ID_NOT_VERIFIED")

    raw_info = run_json("d1", "info", database_name, "--json")
    info = find_database_info(raw_info)
    if info is None:
        raise ValueError("D1_DATABASE_INFO_MISSING")
    if info.get("uuid") != database_id:
        raise ValueError("D1_DATABASE_ID_MISMATCH")
    if info.get("name") != database_name:
        raise ValueError("D1_DATABASE_NAME_MISMATCH")

    def query(sql):
        return run_json(
            "d1",
            "execute",
            database_name,
            "--remote",
            "--json",
            "--command",
            sql,
        )

    schema = query(SCHEMA_QUERY)
    schema_rows = preflight.rows_of(schema)
    if any(row.get("name") == preflight.LEDGER_TABLE for row in schema_rows):
        ledger = query(LEDGER_QUERY)
        preflight.rows_of(ledger)
    else:
        ledger = {"absent": True}
    foreign_keys = query(FOREIGN_KEY_QUERY)
    preflight.rows_of(foreign_keys)

    raw_time_travel = run_json("d1", "time-travel", "info", database_name, "--json")
    bookmark = find_bookmark(raw_time_travel)
    if bookmark is None:
        raise ValueError("D1_TIME_TRAVEL_BOOKMARK_MISSING")

    write_json(evidence_dir / "account.json", {
        "account_id": account_id,
        "membership_verified": True,
        "identity_probe": "wrangler whoami --account --json",
        "identity_sha256": hashlib.sha256(
            json.dumps(identity, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest(),
    })
    write_json(evidence_dir / "info.json", {"uuid": info["uuid"], "name": info["name"]})
    write_json(evidence_dir / "ledger.json", ledger)
    write_json(evidence_dir / "schema.json", schema)
    write_json(evidence_dir / "foreign_keys.json", foreign_keys)
    write_json(bookmark_out, {
        "format": 1,
        "captured_at": datetime.now(timezone.utc).isoformat(),
        "environment": environment,
        "account_id": account_id,
        "database_id": database_id,
        "database_name": database_name,
        "bookmark": bookmark,
        "time_travel_info": raw_time_travel,
    })
    return {
        "environment": environment,
        "account_id": account_id,
        "database_id": database_id,
        "database_name": database_name,
        "evidence_dir": str(evidence_dir),
        "bookmark_file": str(bookmark_out),
        "read_only_commands": 5 if isinstance(ledger, dict) and ledger.get("absent") else 6,
        "result": "PASS",
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True, help="target JSON from d1_preflight.py prepare-target")
    parser.add_argument("--config", required=True, help="Wrangler JSONC config for that target")
    parser.add_argument("--out-dir", required=True, help="Directory for account/info/ledger/schema/foreign_keys JSON")
    parser.add_argument("--bookmark-out", required=True, help="Path for the Time Travel recovery bookmark JSON")
    args = parser.parse_args(argv)
    try:
        target = json.loads(Path(args.target).read_text(encoding="utf-8"))
        result = capture_evidence(target, args.config, args.out_dir, args.bookmark_out)
    except (OSError, json.JSONDecodeError, ValueError, subprocess.CalledProcessError) as error:
        print(json.dumps({"result": "FAIL", "error": str(error) or type(error).__name__}), file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
