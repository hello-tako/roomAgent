"""Synthetic local SQLite evidence only. No account IDs, browser, credentials or network."""
import copy
import json
import sqlite3
import tempfile
import subprocess
import sys
import time
import unittest
from pathlib import Path

import d1_preflight as d
import kumiro_bootstrap as k


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.t = {"environment":"prod-kumiro","worker":"kumiro-api","databaseName":"kumiro-prod-db",
                  "databaseId":"11112222-4444-4666-8888-111122223333","accountId":"12"*16,"zoneId":"21"*16}
        site, api = k.names_from_brand()
        self.cfg = {"name":"kumiro-api","vars":{"ENV":"prod-kumiro"},"workers_dev":False,"preview_urls":False,
              "d1_databases":[{"binding":"DB","database_id":self.t["databaseId"],"database_name":"kumiro-prod-db"}],
              "r2_buckets":[{"binding":"ARTIFACTS","bucket_name":"kumiro-prod-artifacts"}],
              "queues":{key:[{"queue":q} for q in sorted(k.QUEUES)] for key in ("consumers","producers")},
              "workflows":[
                  {"binding":"PRODUCTION_TASK","name":"kumiro-prod-production-task","class_name":"ProductionTaskWorkflow"},
                  {"binding":"AGENT_TURN","name":"kumiro-prod-agent-turn","class_name":"AgentTurnWorkflow"}],
              "durable_objects":{"bindings":[{"name":n.upper(),"class_name":n+"DO"} for n in ("Organization","Room","Agent","Task","Artifact")]},
              "routes":[{"pattern":api,"custom_domain":True}]}
        for entry in self.cfg["queues"]["producers"]:
            entry["binding"] = entry["queue"].removeprefix("kumiro-prod-").upper().replace("-","_")
        self.ev = {"identity":{key:v for key,v in self.t.items() if key!="environment"} | {"zoneName":site},
                   "schema":[],"foreign_keys":[],"ledger":{"absent":True},
                   "firstState":dict.fromkeys(("human_users","organizations","platform_admins","human_identities"),0)}
        for i in range(1,24):
            name=f"{i:04d}_"+("kumiro_platform" if i==23 else "fixture")+".sql"
            sql=f"CREATE TABLE fixture_{i}(item TEXT);"
            (self.path / name).write_text(sql)
            self.db.executescript(sql)
        self.m = d.build_manifest(self.path)

    def checked(self):
        return k.preflight(self.t,self.cfg,self.ev,self.m,self.path)

    def make_full(self):
        self.db.execute("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT)")
        names=[p["name"] for p in self.m["migrations"]]
        self.ev["ledger"]=[{"id":i,"name":n} for i,n in enumerate(names,1)]
        self.ev["schema"]=d.sqlite_schema_rows(self.db)

    def test_preflight_empty_and_full_offline(self):
        self.assertEqual(len(self.checked()["pending"]),23)
        self.make_full(); report=self.checked()
        self.assertEqual(report["pending"],[]);self.assertFalse(report["applyAuthorized"])

    def test_dashboard_config_and_target_must_agree(self):
        for key, new in [("accountId","ca"*16),("worker","legacy"),("zoneId","bc"*16),
                         ("databaseId",d.PINNED_STAGING_D1),("databaseId",d.PINNED_PUBLIC_D1),
                         ("databaseId","00000000-0000-4000-8000-000000000001")]:
            with self.subTest(key=key,new=new),self.assertRaises(ValueError):
                k.preflight(dict(self.t,**{key:new}),self.cfg,self.ev,self.m,self.path)
        for key, new in [("d1_databases",[]),("preview_urls",True),("r2_buckets",[]),("queues",{}),
                         ("vars",{"ENV":"prod-kumiro","LOCAL_PRODUCT_FIXTURE":"enabled"}),
                         ("routes",[{"pattern":"legacy.invalid","custom_domain":True}]),
                         ("workflows",[]),
                         ("workflows",self.cfg["workflows"][:1]),
                         ("workflows",self.cfg["workflows"] + [{"binding":"EXTRA","name":"extra","class_name":"ExtraWorkflow"}])]:
            with self.subTest(key=key),self.assertRaises(ValueError):
                k.preflight(self.t,dict(self.cfg,**{key:new}),self.ev,self.m,self.path)

    def test_fk_drift_ledger_and_modified_migration(self):
        self.make_full()
        for key, new in [("foreign_keys",[{"problem":1}]),("schema",[]),("foreign_keys",{"success":False,"results":[]}),("ledger",self.ev["ledger"][1:])]:
            with self.subTest(key=key),self.assertRaises(ValueError):
                k.preflight(self.t,self.cfg,dict(self.ev,**{key:new}),self.m,self.path)
        next(self.path.glob("*.sql")).write_text("SELECT 1;")
        with self.assertRaisesRegex(ValueError,"MIGRATION_MANIFEST"): self.checked()

    def test_expiring_plan_requires_empty_state_and_only_prints_reviewable_digest(self):
        self.make_full(); pre=self.checked(); now=1800000000
        p=dict(self.t,schemaDigest=pre["schemaDigest"],repositorySha="ab"*20,adminAudience="ba"*32,
               issuer="https://fixture-team.cloudflareaccess.com",email="nobody@example.invalid",subject="fixture",
               orgName="Fixture only",ownerDisplayName="Fixture owner",approvalRef="local-approval",expiresAt=str(now+300))
        result=k.plan_report(p,self.t,self.ev,pre,now)
        self.assertFalse(result["applyAuthorized"]);self.assertNotIn(p["email"],json.dumps(result))
        self.assertEqual(result["planDigest"], k.sha(dict(reversed(list(p.items())))))
        self.assertIn(result["planDigest"],result["receiptSqlForOwnerReview"])
        for change in [{"expiresAt":str(now)},{"expiresAt":str(now+1801)},{"extra":"unexpected"},{"subject":""},{"schemaDigest":"ac"*32}]:
            with self.subTest(change=change),self.assertRaises(ValueError):
                k.plan_report(dict(p,**change),self.t,self.ev,pre,now)
        ev=copy.deepcopy(self.ev);ev["firstState"]["human_users"]=1
        with self.assertRaisesRegex(ValueError,"NOT_EMPTY"):k.plan_report(p,self.t,ev,pre,now)

    def test_real_release_contract_via_cli_with_synthetic_identity_and_local_db(self):
        path = k.ROOT/"apps/api/wrangler.kumiro.jsonc"
        if not path.exists(): self.skipTest("integrated P11 config not yet present")
        cfg=d.load_jsonc(path)
        require_db = cfg["d1_databases"][0]
        self.assertEqual(require_db["binding"],"DB")
        # Production binds the dedicated production D1 (PR #51); the staging config keeps the
        # approved non-production D1. The rest of this test runs on a local synthetic copy.
        self.assertEqual(require_db["database_name"], "kumiro-prod-db")
        staging = d.load_jsonc(k.ROOT/"apps/api/wrangler.kumiro.staging.jsonc")["d1_databases"][0]
        self.assertEqual(staging["database_id"], "013c1306-80ae-4de4-a6bd-3891916f41a8")
        require_db["database_id"]=self.t["databaseId"]
        require_db["database_name"]=self.t["databaseName"]
        manifest=json.loads(d.MANIFEST.read_text())
        raw=sqlite3.connect(":memory:")
        self.addCleanup(raw.close)
        raw.execute("PRAGMA foreign_keys=ON")
        raw.execute("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT)")
        for m in manifest["migrations"]:
            raw.executescript((d.MIGRATIONS_DIR/m["name"]).read_text())
            raw.execute("INSERT INTO d1_migrations(name) VALUES(?)",(m["name"],))
        ev={**self.ev, "schema":d.sqlite_schema_rows(raw),
            "ledger":[{"id":i,"name":n} for i,n in raw.execute("SELECT id,name FROM d1_migrations ORDER BY id")]}
        for name,data in {**ev, "config":cfg,"target":self.t}.items():
            (self.path/(name+".json")).write_text(json.dumps(data))
        cmd=[sys.executable,str(k.ROOT/"scripts/kumiro_bootstrap.py")]
        opts=["--config",str(self.path/"config.json"),"--target",str(self.path/"target.json"),"--evidence-dir",str(self.path)]
        pre=json.loads(subprocess.check_output([*cmd,"preflight",*opts],text=True))
        self.assertEqual(pre["result"],"PASS"); self.assertEqual(pre["pending"],[])
        p=dict(self.t,schemaDigest=pre["schemaDigest"],repositorySha="ab"*20,adminAudience="ba"*32,
               issuer="https://fixture-team.cloudflareaccess.com",email="nobody@example.invalid",subject="fixture",
               orgName="Fixture only",ownerDisplayName="Fixture owner",approvalRef="local-approval",expiresAt=str(int(time.time())+300))
        (self.path/"plan.json").write_text(json.dumps(p))
        report=json.loads(subprocess.check_output([*cmd,"plan",*opts,"--plan",str(self.path/"plan.json")],text=True))
        self.assertEqual(report["result"],"PASS"); self.assertEqual(report["remoteWrites"],0)
        # The planner did not insert a receipt. Explicitly apply the proposed receipt only in this
        # isolated in-memory DB; PII and org/admin rows must not be present in the reviewed SQL.
        self.assertEqual(raw.execute("SELECT count(*) FROM platform_audit").fetchone()[0],0)
        raw.execute(report["receiptSqlForOwnerReview"])
        self.assertEqual(raw.execute("SELECT count(*) FROM platform_audit").fetchone()[0],1)
        self.assertEqual(raw.execute("SELECT count(*) FROM platform_admins").fetchone()[0],0)
        self.assertEqual(raw.execute("SELECT count(*) FROM organizations").fetchone()[0],0)


if __name__=="__main__": unittest.main()
