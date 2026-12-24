"""Offline tests for the read-only D1 evidence producer."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util

SPEC = importlib.util.spec_from_file_location(
    "capture_d1_evidence", Path(__file__).resolve().parent / "capture-d1-evidence.py"
)
CAPTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CAPTURE)

ACCOUNT = "1" * 32
DATABASE_ID = "11111111-2222-4333-8444-555555555555"
DATABASE_NAME = "ai-company-os-staging"
TARGET = {
    "environment": "staging",
    "account_id": ACCOUNT,
    "database_id": DATABASE_ID,
    "database_name": DATABASE_NAME,
}
SCHEMA = [{
    "type": "table",
    "name": "d1_migrations",
    "tbl_name": "d1_migrations",
    "sql": "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)",
}]


def wrangler_json(rows):
    return [{"results": rows, "success": True, "meta": {}}]


class FakeRunner:
    def __init__(self, *, account=ACCOUNT, database_id=DATABASE_ID, schema=SCHEMA, bookmark="bm_pre"):
        self.account = account
        self.database_id = database_id
        self.schema = schema
        self.bookmark = bookmark
        self.commands = []

    def __call__(self, command, **kwargs):
        self.commands.append(command)
        self.assert_read_only(command, kwargs)
        args = command[5:]
        if args[0] == "whoami":
            payload = {"accounts": [{"id": self.account}]}
        elif args[:2] == ["d1", "info"]:
            payload = {"uuid": self.database_id, "name": DATABASE_NAME}
        elif args[:2] == ["d1", "execute"]:
            sql = args[args.index("--command") + 1]
            if sql == CAPTURE.SCHEMA_QUERY:
                payload = wrangler_json(self.schema)
            elif sql == CAPTURE.LEDGER_QUERY:
                payload = wrangler_json([{"id": 1, "name": "0001_phase1_schema.sql"}])
            elif sql == CAPTURE.FOREIGN_KEY_QUERY:
                payload = wrangler_json([])
            else:
                raise AssertionError(f"unexpected SQL query: {sql}")
        elif args[:3] == ["d1", "time-travel", "info"]:
            payload = {"bookmark": self.bookmark, "timestamp": "2026-12-24T04:00:00Z"}
        else:
            raise AssertionError(f"unexpected Wrangler command: {args}")
        return SimpleNamespace(stdout=json.dumps(payload), stderr="", returncode=0)

    @staticmethod
    def assert_read_only(command, kwargs):
        assert kwargs["check"] is True
        assert kwargs["capture_output"] is True
        assert kwargs["env"]["WRANGLER_SEND_METRICS"] == "false"
        assert "--config" in command
        if "execute" in command:
            assert "--remote" in command
            sql = command[command.index("--command") + 1].strip().lower()
            assert sql.startswith(("select", "pragma"))
            assert not any(word in sql for word in ("insert", "update", "delete", "drop", "alter", "create"))
        assert not any(part in command for part in ("apply", "restore", "deploy"))


class CaptureEvidenceTests(unittest.TestCase):
    def test_captures_verified_identity_schema_ledger_foreign_keys_and_bookmark(self):
        runner = FakeRunner()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            result = CAPTURE.capture_evidence(
                TARGET,
                root / "wrangler.jsonc",
                root / "evidence",
                root / "bookmark.json",
                runner=runner,
            )
            self.assertEqual(result["result"], "PASS")
            self.assertEqual(result["read_only_commands"], 6)
            self.assertEqual(len(runner.commands), 6)
            self.assertEqual(runner.commands[0][6:9], ["--account", ACCOUNT, "--json"])
            self.assertTrue(all((root / "evidence" / f"{name}.json").stat().st_mode & 0o077 == 0 for name in ("account", "info", "ledger", "schema", "foreign_keys")))
            account = json.loads((root / "evidence" / "account.json").read_text())
            info = json.loads((root / "evidence" / "info.json").read_text())
            ledger = json.loads((root / "evidence" / "ledger.json").read_text())
            bookmark = json.loads((root / "bookmark.json").read_text())
            self.assertTrue(account["membership_verified"])
            self.assertEqual(info, {"uuid": DATABASE_ID, "name": DATABASE_NAME})
            self.assertEqual(CAPTURE.preflight.rows_of(ledger)[0]["name"], "0001_phase1_schema.sql")
            self.assertEqual(bookmark["bookmark"], "bm_pre")
            self.assertEqual(bookmark["database_id"], DATABASE_ID)

    def test_empty_database_records_absent_ledger_without_running_ledger_query(self):
        runner = FakeRunner(schema=[], bookmark="bm_empty")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            result = CAPTURE.capture_evidence(
                TARGET, root / "wrangler.jsonc", root / "evidence", root / "bookmark.json", runner=runner
            )
            self.assertEqual(result["read_only_commands"], 5)
            self.assertEqual(len(runner.commands), 5)
            self.assertEqual(json.loads((root / "evidence" / "ledger.json").read_text()), {"absent": True})

    def test_rejects_unverified_account_before_database_queries(self):
        runner = FakeRunner(account="2" * 32)
        with tempfile.TemporaryDirectory() as temp, self.assertRaisesRegex(
            ValueError, "AUTHENTICATED_ACCOUNT_ID_NOT_VERIFIED"
        ):
            CAPTURE.capture_evidence(
                TARGET, Path(temp) / "wrangler.jsonc", Path(temp) / "evidence", Path(temp) / "bookmark.json", runner=runner
            )
        self.assertEqual(len(runner.commands), 1)

    def test_rejects_wrong_database_identity_before_schema_queries(self):
        runner = FakeRunner(database_id="99999999-2222-4333-8444-555555555555")
        with tempfile.TemporaryDirectory() as temp, self.assertRaisesRegex(
            ValueError, "D1_DATABASE_ID_MISMATCH"
        ):
            CAPTURE.capture_evidence(
                TARGET, Path(temp) / "wrangler.jsonc", Path(temp) / "evidence", Path(temp) / "bookmark.json", runner=runner
            )
        self.assertEqual(len(runner.commands), 2)

    def test_rejects_missing_time_travel_bookmark(self):
        runner = FakeRunner(bookmark="")
        with tempfile.TemporaryDirectory() as temp, self.assertRaisesRegex(
            ValueError, "D1_TIME_TRAVEL_BOOKMARK_MISSING"
        ):
            CAPTURE.capture_evidence(
                TARGET, Path(temp) / "wrangler.jsonc", Path(temp) / "evidence", Path(temp) / "bookmark.json", runner=runner
            )

    def test_rejects_stale_evidence_outputs_before_remote_queries(self):
        runner = FakeRunner()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence_dir = root / "evidence"
            evidence_dir.mkdir()
            (evidence_dir / "schema.json").write_text("stale\n")
            with self.assertRaisesRegex(ValueError, "EVIDENCE_DIR_NOT_EMPTY"):
                CAPTURE.capture_evidence(
                    TARGET, root / "wrangler.jsonc", evidence_dir, root / "bookmark.json", runner=runner
                )
            self.assertEqual(runner.commands, [])

    def test_rejects_existing_bookmark_output_before_remote_queries(self):
        runner = FakeRunner()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bookmark = root / "bookmark.json"
            bookmark.write_text("stale\n")
            with self.assertRaisesRegex(ValueError, "BOOKMARK_OUTPUT_EXISTS"):
                CAPTURE.capture_evidence(
                    TARGET, root / "wrangler.jsonc", root / "evidence", bookmark, runner=runner
                )
            self.assertEqual(runner.commands, [])


if __name__ == "__main__":
    unittest.main()
