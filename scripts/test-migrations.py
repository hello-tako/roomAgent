"""Exercise fresh installs and forward upgrades without any remote database."""
import hashlib
import sqlite3
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import d1_preflight as preflight  # noqa: E402

MIGRATIONS = sorted((Path(__file__).resolve().parent.parent / "migrations").glob("*.sql"))
BEFORE_0013 = [m for m in MIGRATIONS if int(m.name[:4]) < 13]
FROM_0013 = [m for m in MIGRATIONS if int(m.name[:4]) >= 13]
PRESERVED_TABLES = (
    "organizations", "tasks", "artifacts", "artifact_versions", "reviews", "approvals",
    "workflow_runs",
)


def database():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    return db


def apply(db, migrations):
    for migration in migrations:
        db.executescript(migration.read_text())


TASK_ID = "task_" + "1" * 32


def populate_0010(db):
    """Representative pre-0011 production data, including governance evidence."""
    db.execute("INSERT INTO human_users VALUES ('usr_existing', 'Owner', '2026-10-08')")
    db.execute("""INSERT INTO organizations VALUES
        ('org_existing', 'Existing organization', 'active', 'usr_existing',
         '2026-10-08', '2026-10-08')""")
    db.execute("""INSERT INTO tasks
        (id, org_id, title, objective, state, creator_type, creator_id,
         assignee_id, room_id, handoff_count, human_review_required,
         pause_reason, version, created_at, updated_at)
        VALUES (?, 'org_existing', 'Legacy', 'Keep this task', 'CREATED',
                'human', 'usr_existing', NULL, NULL, 0, 0, NULL, 1,
                '2026-10-08', '2026-10-08')""", (TASK_ID,))
    db.execute("""INSERT INTO rooms VALUES
        ('room_existing', 'org_existing', 'Existing room', NULL, 'active', '2026-10-08')""")
    db.execute("""INSERT INTO employees VALUES
        ('emp_existing', 'org_existing', 'Worker', 'active', '2026-10-08', '2026-10-08')""")
    db.execute("UPDATE tasks SET room_id = 'room_existing' WHERE id = ?", (TASK_ID,))
    db.execute("""INSERT INTO artifacts VALUES
        ('art_existing', 'org_existing', 'room_existing', ?, 'employee', 'emp_existing',
         1, '2026-10-08', '2026-10-08')""", (TASK_ID,))
    db.execute("""INSERT INTO artifact_versions VALUES
        ('org_existing', 'art_existing', 1,
         'org/org_existing/project/room_existing/artifact/art_existing/v1',
         ?, 'text/plain', 1, NULL, '2026-10-08')""", ("1" * 64,))
    db.execute("""INSERT INTO reviews VALUES
        ('rev_existing', 'org_existing', 'art_existing', 1, 'human', 'usr_existing',
         'PASS', 1, 'legacy_review_001', '2026-10-08')""")
    db.execute("""INSERT INTO approvals VALUES
        ('apr_existing', 'org_existing', 'art_existing', 1, 'final', 'human',
         'usr_existing', 'PASS', 'ALLOWED', 1, 'legacy_approval_001', '2026-10-08')""")
    db.execute("""INSERT INTO workflow_runs VALUES
        ('wfr_existing', 'org_existing', 'wfr_existing', ?, 'art_existing', 1,
         'complete', 'complete', 0, '2026-10-08', '2026-10-08')""", (TASK_ID,))
    db.commit()


def table_columns(db):
    return {t: [c[1] for c in db.execute(f"PRAGMA table_info({t})")] for t in PRESERVED_TABLES}


def table_digest(db, columns):
    """Digest of pre-existing columns; later forward migrations may only add columns."""
    digest = {}
    for table, names in columns.items():
        rows = db.execute(f"SELECT {', '.join(names)} FROM {table}").fetchall()
        text = "\n".join(sorted(repr(row) for row in rows))
        digest[table] = (len(rows), hashlib.sha256(text.encode()).hexdigest())
    return digest


def schema_fingerprint(db):
    return preflight.fingerprint(preflight.schema_entries(preflight.sqlite_schema_rows(db)))


def assert_guards(test, db):
    """Tenant, immutability, and FK guards that 0013 must restore after its table rebuild."""
    for statement, message in (
        ("UPDATE artifact_versions SET size = 2 WHERE version = 1", "ARTIFACT_IMMUTABLE"),
        ("DELETE FROM artifact_versions WHERE version = 1", "ARTIFACT_IMMUTABLE"),
        ("""INSERT INTO artifact_versions VALUES ('org_existing', 'art_existing', 9,
            'wrong/key', '""" + "9" * 64 + """', 'text/plain', 1, NULL, 'now')""", "TENANT_MISMATCH"),
        ("""INSERT INTO reviews VALUES ('rev_cross', 'org_other', 'art_existing', 1, 'human',
            'usr_existing', 'PASS', 1, 'cross_review_0001', 'now')""", "TENANT_MISMATCH"),
        ("""INSERT INTO approvals VALUES ('apr_cross', 'org_existing', 'art_existing', 7, 'final',
            'human', 'usr_existing', 'PASS', 'ALLOWED', 1, 'cross_approval_01', 'now')""", "TENANT_MISMATCH"),
        ("DELETE FROM workflow_runs", "WORKFLOW_IMMUTABLE"),
    ):
        with test.assertRaisesRegex(sqlite3.IntegrityError, message):
            db.execute(statement)
    test.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class MigrationTests(unittest.TestCase):
    def test_fresh_schema(self):
        with database() as db:
            apply(db, MIGRATIONS)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertIsNotNone(db.execute(
                "SELECT name FROM sqlite_master WHERE name = 'artifacts_task_room_integrity'"
            ).fetchone())
            self.assertIsNotNone(db.execute(
                "SELECT name FROM sqlite_master WHERE name = 'human_sessions'"
            ).fetchone())

    def test_0049_normalizes_only_unfinished_dependencies_on_a_copy(self):
        with database() as source, database() as copy:
            apply(source, [m for m in MIGRATIONS if m.name[:4] <= '0010'])
            populate_0010(source)
            apply(source, [m for m in MIGRATIONS if '0010' < m.name[:4] < '0049'])
            def add(name, state, parent=TASK_ID):
                source.execute("""INSERT INTO tasks
                    (id,org_id,title,objective,state,creator_type,creator_id,assignee_id,room_id,
                     handoff_count,human_review_required,pause_reason,version,created_at,updated_at)
                    SELECT ?,org_id,title,objective,?,creator_type,creator_id,'emp_existing',room_id,
                           0,0,NULL,3,created_at,updated_at FROM tasks WHERE id=?""", (name, state, TASK_ID))
                if parent:
                    source.execute("INSERT INTO task_dependencies VALUES ('org_existing',?,?)", (name, parent))
            add('placeholder-failed', 'FAILED', None)
            add('placeholder-done', 'COMPLETED', None)
            add('placeholder-waived', 'QUEUED', 'placeholder-failed')
            source.execute("""INSERT INTO task_dependency_waivers VALUES
                ('org_existing','placeholder-waived','placeholder-failed')""")
            add('placeholder-ready', 'QUEUED', 'placeholder-done')
            add('placeholder-failure', 'CREATED', 'placeholder-failed')
            for state in ('CREATED', 'QUEUED', 'DELIVERED', 'ACKNOWLEDGED', 'PAUSED', 'CANCELLED', 'COMPLETED'):
                add('placeholder-' + state, state)
            source.commit()
            source.backup(copy)
            upgrade = [m for m in MIGRATIONS if m.name[:4] == '0049']
            self.assertEqual(len(upgrade), 1)
            apply(copy, upgrade)
            apply(copy, upgrade)
            def rows(db):
                return {r[0]: r[1:] for r in db.execute('SELECT id,state,pause_reason,assignee_id,version FROM tasks')}
            original = rows(source)
            expected = dict(original)
            for state in ('CREATED', 'QUEUED', 'DELIVERED', 'ACKNOWLEDGED'):
                expected['placeholder-' + state] = ('BLOCKED', 'DEPENDENCY_PENDING', 'emp_existing', 3)
            expected['placeholder-failure'] = ('BLOCKED', 'UPSTREAM_FAILED', 'emp_existing', 3)
            self.assertEqual(rows(copy), expected)
            self.assertEqual(rows(source), original)
            for table in ('task_dependencies', 'task_dependency_waivers'):
                self.assertEqual(source.execute(f'SELECT * FROM {table}').fetchall(),
                                 copy.execute(f'SELECT * FROM {table}').fetchall())
            self.assertEqual(copy.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_0048_imports_only_explicit_policy_settings_and_real_role_history(self):
        with database() as db:
            apply(db, [m for m in MIGRATIONS if m.name[:4] <= '0010'])
            populate_0010(db)
            apply(db, [m for m in MIGRATIONS if '0010' < m.name[:4] < '0048'])
            for room in ('placeholder-member', 'placeholder-removed', 'placeholder-outbound'):
                db.execute("""INSERT INTO rooms(id,org_id,name,status,created_at)
                    VALUES (?,'org_existing',?,'active','2026-10-08')""", (room, room))
            db.execute("""INSERT INTO room_roles VALUES
                ('org_existing','placeholder-member','human','placeholder-user','member')""")
            self.assertEqual(db.execute('SELECT room_id FROM room_approval_policy').fetchall(),
                             [('placeholder-member',)])
            db.executemany("""INSERT INTO room_activity(org_id,room_id,actor_id,action,subject)
                VALUES ('org_existing',?,'placeholder-owner',?,?)""", [
                ('placeholder-member', 'approval.policy.outbound', 'true'),
                ('placeholder-member', 'approval.policy.outbound', 'false'),
                ('placeholder-outbound', 'approval.policy.outbound', 'false'),
                ('placeholder-outbound', 'approval.policy.outbound', 'true'),
                ('placeholder-removed', 'approval.policy.enabled', 'placeholder-removed'),
                ('placeholder-removed', 'role.member', 'placeholder-user'),
                ('placeholder-removed', 'role.removed', 'placeholder-user'),
                ('room_existing', 'approval.policy.enabled', 'room_existing'),
                ('room_existing', 'role.removed', 'placeholder-absent'),
            ])
            apply(db, [m for m in MIGRATIONS if m.name[:4] == '0048'])
            db.execute('DELETE FROM room_activity')
            self.assertEqual(db.execute("""SELECT room_id,enabled,had_roles,require_outbound_approval
                FROM room_approval_policy ORDER BY room_id""").fetchall(), [
                ('placeholder-member', 0, 1, 0),
                ('placeholder-outbound', 0, 0, 1),
                ('placeholder-removed', 1, 1, 0),
                ('room_existing', 1, 0, 0),
            ])
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_upgrade_preserves_existing_data(self):
        with database() as db:
            historical = [m for m in MIGRATIONS if int(m.name[:4]) <= 10]
            upgrades = [m for m in MIGRATIONS if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            task_id = TASK_ID
            apply(db, upgrades)
            self.assertEqual(db.execute("SELECT size FROM artifact_versions").fetchall(), [(1,)])
            self.assertEqual(db.execute("SELECT result FROM reviews").fetchall(), [("PASS",)])
            self.assertEqual(db.execute("SELECT decision FROM approvals").fetchall(), [("PASS",)])
            db.execute("""INSERT INTO artifact_versions VALUES
                ('org_existing', 'art_existing', 2,
                 'org/org_existing/project/room_existing/artifact/art_existing/v2',
                 ?, 'video/mp4', 1048577, NULL, '2026-10-08')""", ("2" * 64,))
            with self.assertRaisesRegex(sqlite3.IntegrityError, "ARTIFACT_IMMUTABLE"):
                db.execute("UPDATE artifact_versions SET size = 2 WHERE version = 1")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "ARTIFACT_IMMUTABLE"):
                db.execute("DELETE FROM artifact_versions WHERE version = 1")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "TENANT_MISMATCH"):
                db.execute("""INSERT INTO artifact_versions VALUES
                    ('org_existing', 'art_existing', 3, 'wrong/key', ?,
                     'text/plain', 1, NULL, '2026-10-08')""", ("3" * 64,))
            with self.assertRaisesRegex(sqlite3.IntegrityError, "ROOM_MISMATCH"):
                db.execute("""INSERT INTO artifacts VALUES
                    ('art_wrong_room', 'org_existing', 'room_missing', ?, 'employee',
                     'emp_existing', 1, '2026-10-08', '2026-10-08')""", (task_id,))
            self.assertEqual(db.execute(
                "SELECT completion_policy, correlation_id FROM tasks WHERE id = ?",
                (task_id,)
            ).fetchone(), ("NONE", "corr_" + "1" * 32))
            self.assertEqual(db.execute(
                "SELECT name FROM organizations WHERE id = 'org_existing'"
            ).fetchone(), ("Existing organization",))
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_0017_backfills_role_permissions_idempotently(self):
        with database() as db:
            before_0017 = [m for m in MIGRATIONS if int(m.name[:4]) < 17]
            migration_0017 = [m for m in MIGRATIONS if int(m.name[:4]) == 17]
            self.assertEqual(len(migration_0017), 1)
            apply(db, before_0017)
            db.execute("INSERT INTO human_users VALUES ('usr_1', 'Owner 1', '2026-10-08')")
            db.execute("INSERT INTO organizations VALUES ('org_1', 'Org 1', 'active', 'usr_1', '2026-10-08', '2026-10-08')")
            db.execute("INSERT INTO organizations VALUES ('org_2', 'Org 2', 'active', 'usr_1', '2026-10-08', '2026-10-08')")
            # Seed pre-M4 system roles (manager without artifact.create, employee without task.create)
            # plus a non-system custom role that must remain untouched.
            db.execute("INSERT INTO roles VALUES ('role_1_mgr', 'org_1', 'manager', 'Manager', 1, '2026-10-08')")
            db.execute("INSERT INTO roles VALUES ('role_1_emp', 'org_1', 'employee', 'Employee', 1, '2026-10-08')")
            db.execute("INSERT INTO roles VALUES ('role_1_qa', 'org_1', 'qa', 'QA', 1, '2026-10-08')")
            db.execute("INSERT INTO roles VALUES ('role_2_mgr', 'org_2', 'manager', 'Manager', 1, '2026-10-08')")
            db.execute("INSERT INTO roles VALUES ('role_2_emp', 'org_2', 'employee', 'Employee', 1, '2026-10-08')")
            db.execute("INSERT INTO roles VALUES ('role_2_custom', 'org_2', 'custom_mgr', 'Custom', 0, '2026-10-08')")
            # Org 2 already has artifact.create on manager to verify INSERT OR IGNORE idempotency
            db.execute("INSERT INTO role_permissions VALUES ('org_2', 'role_2_mgr', 'artifact.create')")
            db.commit()

            apply(db, migration_0017)
            # Re-running must be a no-op without integrity errors
            apply(db, migration_0017)

            granted = set(
                db.execute("SELECT org_id, role_id, permission_code FROM role_permissions").fetchall()
            )
            self.assertEqual(
                granted,
                {
                    ("org_1", "role_1_mgr", "artifact.create"),
                    ("org_1", "role_1_emp", "task.create"),
                    ("org_2", "role_2_mgr", "artifact.create"),
                    ("org_2", "role_2_emp", "task.create"),
                },
            )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_0018_normalizes_legacy_lease_repo_without_changing_paths(self):
        with database() as db:
            before_0018 = [m for m in MIGRATIONS if int(m.name[:4]) < 18]
            migration_0018 = [m for m in MIGRATIONS if int(m.name[:4]) == 18]
            self.assertEqual(len(migration_0018), 1)
            apply(db, before_0018)
            db.execute("INSERT INTO human_users VALUES ('usr_1', 'Owner', '2026-10-08')")
            db.execute(
                "INSERT INTO organizations VALUES "
                "('org_1', 'Org 1', 'active', 'usr_1', '2026-10-08', '2026-10-08')"
            )
            paths_json = '["src/CaseSensitive/File.ts"]'
            db.execute(
                """INSERT INTO leases
                   (id, org_id, room_id, task_id, employee_id, repo, paths_json,
                    status, acquired_at, expires_at, released_at)
                   VALUES ('lse_legacy', 'org_1', NULL, 'task_legacy', 'emp_legacy',
                           ' Acme/DemoApp ', ?, 'active', '2026-10-08', '2026-10-09', NULL)""",
                (paths_json,),
            )

            apply(db, migration_0018)
            apply(db, migration_0018)
            self.assertEqual(
                db.execute("SELECT repo, paths_json FROM leases WHERE id = 'lse_legacy'").fetchone(),
                ("acme/demoapp", paths_json),
            )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_0019_creates_github_gate_tables_and_enforces_installation_scope(self):
        with database() as db:
            before_0019 = [m for m in MIGRATIONS if int(m.name[:4]) < 19]
            migration_0019 = [m for m in MIGRATIONS if int(m.name[:4]) == 19]
            self.assertEqual(len(migration_0019), 1)
            historical = [m for m in before_0019 if int(m.name[:4]) <= 10]
            upgrades = [m for m in before_0019 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            apply(db, migration_0019)

            db.execute(
                "INSERT INTO github_installations VALUES "
                "('org_existing', '987654321', 'hello-tako', '2026-12-10', NULL)"
            )
            db.execute(
                "INSERT INTO org_repos VALUES "
                "('org_existing', 'hello-tako/roomAgent', '987654321', 'main', "
                "'usr_existing', '2026-12-10')"
            )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "FOREIGN KEY constraint failed"):
                db.execute(
                    "INSERT INTO org_repos VALUES "
                    "('org_existing', 'hello-tako/other', '987654322', 'main', "
                    "'usr_existing', '2026-12-10')"
                )

            db.execute("INSERT INTO github_deliveries VALUES ('delivery_1', 'pull_request', 'now')")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO github_deliveries VALUES ('delivery_1', 'check_run', 'now')")

            db.execute(
                "INSERT INTO artifact_github_state "
                "(artifact_id, repo_full_name, pr_number, head_sha, updated_at) "
                "VALUES ('art_existing', 'hello-tako/roomAgent', 12, 'abc123', 'now')"
            )
            self.assertEqual(
                db.execute(
                    "SELECT ci_state, review_state, lease_check, violation_paths_json "
                    "FROM artifact_github_state WHERE artifact_id = 'art_existing'"
                ).fetchone(),
                ("unknown", "unknown", "unchecked", "[]"),
            )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "CHECK constraint failed"):
                db.execute(
                    "UPDATE artifact_github_state SET ci_state = 'green' "
                    "WHERE artifact_id = 'art_existing'"
                )
            db.execute(
                "INSERT INTO github_audit_events VALUES "
                "('evt_github_1', 'org_existing', 'human', 'usr_existing', 'repo.linked', "
                "'hello-tako/roomAgent', '987654321', 'now')"
            )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "GITHUB_AUDIT_IMMUTABLE"):
                db.execute(
                    "UPDATE github_audit_events SET action = 'repo.unlinked' "
                    "WHERE event_id = 'evt_github_1'"
                )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "GITHUB_AUDIT_IMMUTABLE"):
                db.execute("DELETE FROM github_audit_events WHERE event_id = 'evt_github_1'")
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class Migration0013RecoveryTests(unittest.TestCase):
    """Offline model of the 0013 runbook. A SQLite backup stands in for a D1 Time Travel
    bookmark; it does not certify remote D1 restore behaviour."""

    def migrated_to_0012(self):
        db = database()
        apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 10])
        populate_0010(db)
        apply(db, [m for m in BEFORE_0013 if int(m.name[:4]) > 10])
        return db

    def test_populated_0010_to_latest_preserves_data_and_guards(self):
        db = self.migrated_to_0012()
        columns = table_columns(db)
        before = table_digest(db, columns)
        apply(db, FROM_0013)
        self.assertEqual(table_digest(db, columns), before)
        self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[-1])
        assert_guards(self, db)

    def test_restore_checkpoint_returns_exact_pre_0013_state(self):
        db = self.migrated_to_0012()
        columns = table_columns(db)
        before_data = table_digest(db, columns)
        before_schema = schema_fingerprint(db)
        self.assertEqual(before_schema, preflight.expected_fingerprints(MIGRATIONS)[12])
        checkpoint = sqlite3.connect(":memory:")
        db.backup(checkpoint)

        apply(db, FROM_0013)
        db.execute("""INSERT INTO artifact_versions VALUES
            ('org_existing', 'art_existing', 2,
             'org/org_existing/project/room_existing/artifact/art_existing/v2',
             ?, 'video/mp4', 1048577, NULL, '2026-10-09')""", ("2" * 64,))
        db.commit()

        # Database restore, not code rollback: writes after the checkpoint are lost.
        checkpoint.backup(db)
        self.assertEqual(schema_fingerprint(db), before_schema)
        self.assertEqual(table_columns(db), columns)
        self.assertEqual(table_digest(db, columns), before_data)
        self.assertEqual(db.execute(
            "SELECT COUNT(*) FROM artifact_versions WHERE version = 2").fetchone(), (0,))

        # The restored database is a clean 0012 state that can be migrated forward again.
        apply(db, FROM_0013)
        self.assertEqual(table_digest(db, columns), before_data)
        assert_guards(self, db)

    def test_failed_0013_rolls_back_atomically(self):
        db = self.migrated_to_0012()
        columns = table_columns(db)
        before_data = table_digest(db, columns)
        before_schema = schema_fingerprint(db)
        db.isolation_level = None
        db.execute("BEGIN")
        statements = [s for s in FROM_0013[0].read_text().split(";") if s.strip()]
        with self.assertRaises(sqlite3.OperationalError):
            for statement in statements[:6]:
                db.execute(statement)
            db.execute("SELECT simulated_failure FROM artifact_versions")
        db.execute("ROLLBACK")
        self.assertEqual(schema_fingerprint(db), before_schema)
        self.assertEqual(table_digest(db, columns), before_data)
        self.assertIsNotNone(db.execute(
            "SELECT name FROM sqlite_master WHERE name = 'reviews_same_org'").fetchone())


class WorkflowHoldPolicyTests(unittest.TestCase):
    """Database-level enforcement of the 0015 hold/release policy, independent of the API."""

    def setUp(self):
        self.db = database()
        apply(self.db, [m for m in MIGRATIONS if int(m.name[:4]) <= 10])
        populate_0010(self.db)
        apply(self.db, [m for m in MIGRATIONS if int(m.name[:4]) > 10])
        self.serial = 0

    def tearDown(self):
        self.db.close()

    def run_with_claim(self, status="running", reason=None, iteration=0, actor=("human", "usr_existing")):
        self.serial += 1
        run_id = "wfr_" + format(self.serial, "032x")
        self.db.execute("""INSERT INTO workflow_start_claims VALUES
            (?, 'org_existing', ?, 'art_existing', 1, ?, ?, ?, 'claimed', NULL, 'now', 'now')""",
            (run_id, TASK_ID, actor[0], actor[1], f"key_{self.serial:08d}"))
        self.db.execute("UPDATE workflow_start_claims SET state = 'created' WHERE id = ?", (run_id,))
        self.db.execute("""INSERT INTO workflow_runs
            (id, org_id, instance_id, task_id, artifact_id, artifact_version, status, stage,
             iteration, created_at, updated_at)
            VALUES (?, 'org_existing', ?, ?, 'art_existing', 1, 'running', 'qa_review', 0, 'now', 'now')""",
            (run_id, run_id, TASK_ID))
        if status != "running":
            self.db.execute(
                "UPDATE workflow_runs SET status = ?, hold_reason = ?, iteration = ? WHERE id = ?",
                (status, reason, iteration, run_id))
        return run_id

    def release(self, run_id, reason):
        self.db.execute(
            "UPDATE workflow_start_claims SET state = 'released', release_reason = ? WHERE id = ?",
            (reason, run_id))

    def resolve(self, run_id, reason, policy, actor_type="human", actor_id="usr_existing"):
        self.serial += 1
        self.db.execute("""INSERT INTO workflow_run_resolutions VALUES
            (?, 'org_existing', ?, ?, ?, ?, ?, ?, ?, 'now')""",
            (f"evt_{self.serial}", run_id, TASK_ID, reason, policy, actor_type, actor_id,
             f"resolve_{self.serial:06d}"))

    def test_held_runs_need_a_matching_resolution(self):
        run_id = self.run_with_claim("paused", "LOOP_GUARD", 8)
        for reason in ("completed", "never_registered", "instance_failed", "resolved"):
            with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_RELEASE_DENIED"):
                self.release(run_id, reason)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "RESOLUTION_POLICY"):
            self.resolve(run_id, "LOOP_GUARD", "workflow_approver")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "RESOLUTION_POLICY"):
            self.resolve(run_id, "LOOP_GUARD", "owner_human", "employee", "emp_existing")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_NOT_HELD"):
            self.resolve(run_id, "TIMEOUT", "workflow_approver")
        self.resolve(run_id, "LOOP_GUARD", "owner_human")
        self.release(run_id, "resolved")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_IMMUTABLE"):
            self.db.execute("UPDATE workflow_runs SET status = 'running', hold_reason = NULL WHERE id = ?", (run_id,))

    def test_run_holds_are_final_and_carry_a_reason(self):
        run_id = self.run_with_claim()
        with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_HOLD_REASON"):
            self.db.execute("UPDATE workflow_runs SET status = 'paused' WHERE id = ?", (run_id,))
        self.db.execute(
            "UPDATE workflow_runs SET status = 'paused', hold_reason = 'TIMEOUT' WHERE id = ?", (run_id,))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_IMMUTABLE"):
            self.db.execute("UPDATE workflow_runs SET hold_reason = 'INSTANCE_FAILED' WHERE id = ?", (run_id,))

    def test_starter_cannot_resolve_their_own_run(self):
        run_id = self.run_with_claim("paused", "TIMEOUT", actor=("employee", "emp_existing"))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "RESOLUTION_POLICY"):
            self.resolve(run_id, "TIMEOUT", "workflow_approver", "employee", "emp_existing")

    def test_automatic_recovery_is_limited(self):
        progressed = self.run_with_claim("paused", "INSTANCE_FAILED", 1)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_RELEASE_DENIED"):
            self.release(progressed, "instance_failed")
        self.resolve(progressed, "INSTANCE_FAILED", "workflow_approver")
        self.release(progressed, "resolved")
        for _ in range(2):
            self.release(self.run_with_claim("paused", "INSTANCE_FAILED", 0), "instance_failed")
        third = self.run_with_claim("paused", "INSTANCE_FAILED", 0)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "WORKFLOW_RELEASE_DENIED"):
            self.release(third, "instance_failed")

    def test_resolution_budget_per_task(self):
        for _ in range(3):
            run_id = self.run_with_claim("paused", "TIMEOUT")
            self.resolve(run_id, "TIMEOUT", "workflow_approver")
            self.release(run_id, "resolved")
        fourth = self.run_with_claim("paused", "TIMEOUT")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "RESOLUTION_BUDGET_EXHAUSTED"):
            self.resolve(fourth, "TIMEOUT", "workflow_approver")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "AUDIT_IMMUTABLE"):
            self.db.execute("DELETE FROM workflow_run_resolutions")

    def test_human_identity_requires_provisioned_subject(self):
        insert = """INSERT INTO human_identities
            (id, issuer, email, subject, user_id, attestation_ref, status, created_at, updated_at)
            VALUES (?, 'https://team.cloudflareaccess.com', ?, ?, 'usr_existing', ?, 'active', 'now', 'now')"""
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(insert, ("hid_" + "1" * 32, "a@b.test", None, "CHANGE-0001"))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(insert, ("hid_" + "2" * 32, "a@b.test", "sub-a", None))
        self.db.execute(insert, ("hid_" + "3" * 32, "a@b.test", "sub-a", "CHANGE-0001"))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "IDENTITY_IMMUTABLE"):
            self.db.execute("UPDATE human_identities SET subject = 'sub-b'")
        self.db.execute("UPDATE human_identities SET status = 'disabled'")


class W1PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w1_migrations_preserve_tasks_rooms_billing_and_immutable_audit(self):
        with database() as db:
            pre_w1 = [m for m in MIGRATIONS if int(m.name[:4]) <= 49]
            w1 = [m for m in MIGRATIONS if 50 <= int(m.name[:4]) <= 59]
            self.assertEqual(len(w1), 10)
            historical = [m for m in pre_w1 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w1 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_1', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            apply(db, w1)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            db.execute(
                "INSERT INTO org_immutable_audit_logs VALUES "
                "('aud_1', 'org_existing', 1, '0000', '1111', 'human', 'usr_existing', 'auth.login', 'login', NULL, NULL, '{}', NULL, '2026-12-16T00:00:00Z')"
            )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "IMMUTABLE_AUDIT_LOG"):
                db.execute("UPDATE org_immutable_audit_logs SET action = 'tamper' WHERE id = 'aud_1'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "IMMUTABLE_AUDIT_LOG"):
                db.execute("DELETE FROM org_immutable_audit_logs WHERE id = 'aud_1'")
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class W2PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w2_migrations_preserve_tasks_rooms_billing_and_enforce_w2_constraints(self):
        with database() as db:
            pre_w2 = [m for m in MIGRATIONS if int(m.name[:4]) <= 59]
            w2 = [m for m in MIGRATIONS if 60 <= int(m.name[:4]) <= 69]
            self.assertEqual(len(w2), 10)
            historical = [m for m in pre_w2 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w2 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_w2', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO room_memory "
                "(id, org_id, room_id, kind, body, created_by, created_at, command_key) "
                "VALUES ('mem_w2_1', 'org_existing', 'room_existing', 'fact', 'API target v2', 'usr_existing', 'now', 'k1')"
            )
            apply(db, w2)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            db.execute(
                "INSERT INTO agent_directory_profiles VALUES "
                "('adp_1', 'org_existing', 'claude-architect', 'Claude Architect', 'anthropic', 'claude', 'mcp_oauth', '[\"code\"]', '[\"mcp\"]', 3, 'active', NULL, 'usr_existing', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO room_memory_tags VALUES ('org_existing', 'room_existing', 'mem_w2_1', 'architecture', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO risky_action_approvals "
                    "(id, org_id, room_id, action_kind, target, requested_by_type, requested_by_id, expires_at, created_at) "
                    "VALUES ('raa_bad', 'org_existing', 'room_existing', 'invalid_kind', 'pr/1', 'human', 'usr_existing', 'later', 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class W3PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w3_migrations_preserve_prior_data_and_enforce_constraints(self):
        with database() as db:
            pre_w3 = [m for m in MIGRATIONS if int(m.name[:4]) <= 69]
            w3 = [m for m in MIGRATIONS if 70 <= int(m.name[:4]) <= 79]
            self.assertEqual(len(w3), 10)
            historical = [m for m in pre_w3 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w3 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_w3', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            apply(db, w3)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            db.execute(
                "INSERT INTO w3_collab_documents VALUES "
                "('doc_w3_1', 'org_existing', 'room_existing', 'Spec', 'AQ==', 'AA==', 'hello', 1, 'human', 'usr_existing', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO w3_rich_artifacts VALUES "
                "('art_w3_1', 'org_existing', 'room_existing', 'doc', 'Launch Spec', 'doc_w3_1', '{}', NULL, NULL, NULL, NULL, NULL, 'draft', 1, 'human', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w3_rich_artifacts VALUES "
                    "('art_w3_bad', 'org_existing', 'room_existing', 'invalid_kind', 'Bad', NULL, '{}', NULL, NULL, NULL, NULL, NULL, 'draft', 1, 'human', 'usr_existing', 'now', 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w3_artifact_reviews VALUES "
                    "('rev_bad', 'art_w3_1', 'org_existing', 'room_existing', 0, 'approve', 'in_review', 'approved', 'human', 'usr_existing', NULL, 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class W4PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w4_migrations_preserve_prior_data_and_enforce_constraints(self):
        with database() as db:
            pre_w4 = [m for m in MIGRATIONS if int(m.name[:4]) <= 79]
            w4 = [m for m in MIGRATIONS if 80 <= int(m.name[:4]) <= 89]
            self.assertEqual(len(w4), 10)
            historical = [m for m in pre_w4 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w4 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_w4', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            apply(db, w4)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            db.execute(
                "INSERT INTO w4_pack_installations VALUES "
                "('pin_w4_1', 'org_existing', 'room_existing', 'dev', '1.0.0', 'builtin', '{}', 'usr_existing', 'active', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO w4_commerce_products VALUES "
                "('prd_w4_1', 'org_existing', 'room_existing', 'SKU-1', 'Widget', 'en', 'Desc', 1200, 'USD', NULL, 'shopify', 'pending_approval', NULL, NULL, NULL, 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w4_commerce_products VALUES "
                    "('prd_w4_bad', 'org_existing', 'room_existing', 'SKU-2', 'Bad', 'fr', 'Desc', 100, 'USD', NULL, 'shopify', 'draft', NULL, NULL, NULL, 'now', 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w4_research_sources VALUES "
                    "('src_bad', 'org_existing', 'room_existing', 'claim_1', 'Bad URL', 'javascript:alert(1)', 'x', 'unverified', NULL, NULL, 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class W5PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w5_migrations_preserve_prior_data_and_enforce_constraints(self):
        with database() as db:
            pre_w5 = [m for m in MIGRATIONS if int(m.name[:4]) <= 89]
            w5 = [m for m in MIGRATIONS if 90 <= int(m.name[:4]) <= 99]
            self.assertEqual(len(w5), 10)
            historical = [m for m in pre_w5 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w5 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_w5', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            apply(db, w5)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            db.execute(
                "INSERT INTO w5_chat_connectors VALUES "
                "('cc_w5_1', 'org_existing', 'room_existing', 'emp_existing', 'slack', 'C12345', 'enc:v1:mock', '****', 'allowlist', '[\"U999\"]', 'active', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w5_tool_connectors VALUES "
                    "('tc_w5_bad', 'org_existing', 'room_existing', 'figma', 'read_write', 'fig-1', 'enc:v1:mock', '****', '{}', 'active', 'usr_existing', 'now', 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w5_marketplace_listings VALUES "
                    "('ml_w5_1', 'org_existing', 'usr_existing', 'slug-w5', 'pack', 'Pack', 'Summary', '1.0.0', '{}', 'pending', NULL, NULL, 0, 0, 0, 0, 0, 'now', 'now')"
                )
                db.execute(
                    "INSERT INTO w5_marketplace_reviews VALUES "
                    "('mr_bad', 'ml_w5_1', 'org_existing', 'usr_existing', 6, 'too high', 'now', 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class W7PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w7_migrations_preserve_prior_data_and_enforce_constraints(self):
        with database() as db:
            pre_w7 = [m for m in MIGRATIONS if int(m.name[:4]) <= 99]
            w7 = [m for m in MIGRATIONS if 100 <= int(m.name[:4]) <= 109]
            self.assertEqual(len(w7), 10)
            historical = [m for m in pre_w7 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w7 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_w7', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            apply(db, w7)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            db.execute(
                "INSERT INTO w7_usage_meters VALUES "
                "('org_existing', '2026-12', 42, 7, 12.5, 4096, 2, 1, 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w7_org_role_bindings VALUES "
                    "('rb_bad', 'org_existing', 'usr_existing', 'superadmin', '[]', 'usr_existing', 'active', 'now', 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w7_referral_codes VALUES ('REFW7', 'org_existing', 'usr_existing', 'referral', 'active', 'now')"
                )
                db.execute(
                    "INSERT INTO w7_referral_attributions VALUES ('att_bad', 'REFW7', 'org_existing', 'paid', 'note', 'auto_paid', 'now', 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class W8PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_w8_migrations_preserve_prior_data_and_enforce_constraints(self):
        with database() as db:
            pre_w8 = [m for m in MIGRATIONS if int(m.name[:4]) <= 109]
            w8 = [m for m in MIGRATIONS if 110 <= int(m.name[:4]) <= 115]
            self.assertEqual(len(w8), 6)
            historical = [m for m in pre_w8 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_w8 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_w8', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO human_cookie_sessions "
                "(session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at) "
                "VALUES ('cses_legacy_plain_1234', 'org_existing', 'usr_existing', 'csrf_h', NULL, '2026-12-01T00:00:00.000Z', NULL)"
            )
            hashed_cookie = "a" * 64
            db.execute(
                "INSERT INTO human_cookie_sessions "
                "(session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at) "
                "VALUES (?, 'org_existing', 'usr_existing', 'csrf_h', NULL, '2026-12-01T00:00:00.000Z', NULL)",
                (hashed_cookie,),
            )
            db.execute(
                "INSERT INTO w7_billing_invoices VALUES "
                "('inv_legacy_fake', 'org_existing', 'dinv_fabricated_01', 'pro', 'monthly', 1, 800, 'USD', 'paid', 'activate', NULL, NULL, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')"
            )
            db.execute(
                "INSERT INTO w7_billing_invoices VALUES "
                "('inv_real_pay', 'org_existing', 'pay_real_dodo_01', 'pro', 'monthly', 1, 800, 'USD', 'paid', 'activate', NULL, NULL, 0, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z')"
            )
            apply(db, w8)
            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            self.assertEqual(
                db.execute("SELECT session_id FROM human_cookie_sessions").fetchall(),
                [(hashed_cookie,)],
            )
            self.assertEqual(
                db.execute("SELECT dodo_invoice_id FROM w7_billing_invoices WHERE id = 'inv_legacy_fake'").fetchone(),
                (None,),
            )
            self.assertEqual(
                db.execute("SELECT dodo_invoice_id FROM w7_billing_invoices WHERE id = 'inv_real_pay'").fetchone(),
                ("pay_real_dodo_01",),
            )
            db.execute(
                "INSERT INTO w7_billing_invoices VALUES "
                "('inv_null_2', 'org_existing', NULL, 'pro', 'monthly', 1, 800, 'USD', 'paid', 'renew', NULL, NULL, 0, '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z')"
            )
            db.execute(
                "INSERT INTO org_privacy_policies "
                "(org_id, message_retention_days, audit_retention_days, updated_at) "
                "VALUES ('org_existing', 365, 30, '2026-12-16T00:00:00.000Z')"
            )
            db.execute(
                "INSERT INTO org_immutable_audit_logs VALUES "
                "('aud_old', 'org_existing', 1, 'GENESIS', 'h1', 'human', 'usr_existing', 'auth.login', 'login', NULL, NULL, '{}', NULL, '2020-01-01T00:00:00.000Z')"
            )
            db.execute(
                "INSERT INTO org_immutable_audit_logs VALUES "
                "('aud_recent', 'org_existing', 2, 'h1', 'h2', 'human', 'usr_existing', 'auth.login', 'login', NULL, NULL, '{}', NULL, '2099-01-01T00:00:00.000Z')"
            )
            db.execute("DELETE FROM org_immutable_audit_logs WHERE id = 'aud_old'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, "IMMUTABLE_AUDIT_LOG"):
                db.execute("DELETE FROM org_immutable_audit_logs WHERE id = 'aud_recent'")
            db.execute(
                "INSERT INTO w8_status_components VALUES ('cmp_api', 'api-gateway', 'API Gateway', 'Cổng API', 'API ゲートウェイ', 'operational', 1, 'now')"
            )
            db.execute(
                "INSERT INTO w8_changelog_entries VALUES ('chg_1', 'w8-launch', 'v8.0.0', 'docs', 'Docs Hub', 'Tài liệu', 'ドキュメント', 'Summary EN', 'Summary VI', 'Summary JA', 86, '2026-12-16T00:00:00Z', 'now')"
            )
            db.execute(
                "INSERT INTO w8_system_email_outbox VALUES ('eml_1', 'org_existing', 'welcome', 'vi', 'hash_abc', 'dry_run', 'webhook_bridge', 'mail.kumiro.example', 'Welcome', 'Text', '<p>HTML</p>', 'idem_w8_1', NULL, 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w8_system_email_outbox VALUES ('eml_bad', 'org_existing', 'unknown_tpl', 'vi', 'hash_abc', 'dry_run', 'webhook_bridge', 'mail.kumiro.example', 'Subj', 'Text', '<p>HTML</p>', 'idem_w8_2', NULL, 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class V9PopulatedDatabaseMigrationTests(unittest.TestCase):
    def test_v9_migrations_preserve_prior_data_and_enforce_constraints(self):
        v9 = [m for m in MIGRATIONS if 116 <= int(m.name[:4]) <= 120]
        self.assertEqual(len(v9), 5)
        for migration in v9:
            first_line = migration.read_text().splitlines()[0].strip()
            self.assertTrue(
                first_line.startswith("-- Rollback:"),
                f"{migration.name} must begin with a '-- Rollback:' header",
            )

        with database() as db:
            pre_v9 = [m for m in MIGRATIONS if int(m.name[:4]) <= 115]
            historical = [m for m in pre_v9 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_v9 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)

            db.execute(
                "INSERT INTO organizations VALUES "
                "('org_second', 'Second organization', 'active', 'usr_existing', '2026-10-08', '2026-10-08')"
            )
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_v9', 'usr_existing', 'org_existing', 'pro_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO w3_collab_documents VALUES "
                "('doc_v9_pre', 'org_existing', 'room_existing', 'Pre-V9 Spec', 'AQ==', 'AA==', 'hello', 1, 'human', 'usr_existing', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO mcp_oauth_clients "
                "(client_id, client_name, client_type, redirect_uris_json, grant_types_json, is_dcr, created_at) "
                "VALUES ('cli_v9_1', 'IDE Client', 'public', '[\"cursor://callback\"]', '[\"authorization_code\"]', 0, 'now')"
            )
            db.execute(
                "INSERT INTO mcp_oauth_grants "
                "(id, grant_kind, client_id, org_id, actor_type, actor_id, code_hash, scopes_json, status, expires_at, created_at) "
                "VALUES ('grt_v9_1', 'auth_code', 'cli_v9_1', 'org_existing', 'human', 'usr_existing', 'hash_code_v9_1', '[\"room.read\"]', 'pending', '2027-01-01T00:00:00Z', 'now')"
            )
            db.execute(
                "INSERT INTO risky_action_approvals "
                "(id, org_id, room_id, action_kind, target, requested_by_type, requested_by_id, status, expires_at, created_at) "
                "VALUES ('rap_v9_1', 'org_existing', 'room_existing', 'external_send', 'webhook/1', 'employee', 'emp_existing', 'approved', '2027-01-01T00:00:00Z', 'now')"
            )

            apply(db, v9)

            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(), ("pro_monthly",))
            self.assertEqual(
                db.execute(
                    "SELECT r2_snapshot_key, yjs_byte_length, yjs_sha256 FROM w3_collab_documents WHERE id = 'doc_v9_pre'"
                ).fetchone(),
                (None, 0, None),
            )

            # 0118: mcp_oauth_grants.target_room_id + v9_agent_elicitations
            self.assertEqual(
                db.execute("SELECT target_room_id FROM mcp_oauth_grants WHERE id = 'grt_v9_1'").fetchone(),
                (None,),
            )
            db.execute("UPDATE mcp_oauth_grants SET target_room_id = 'room_existing' WHERE id = 'grt_v9_1'")
            self.assertEqual(
                db.execute("SELECT target_room_id FROM mcp_oauth_grants WHERE id = 'grt_v9_1'").fetchone(),
                ("room_existing",),
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE mcp_oauth_grants SET target_room_id = 'room_missing' WHERE id = 'grt_v9_1'")

            db.execute(
                "INSERT INTO v9_agent_elicitations "
                "(id, org_id, room_id, employee_id, task_id, question, options_json, allow_free_text, status, request_seq, created_at, expires_at) "
                "VALUES ('elc_v9_1', 'org_existing', 'room_existing', 'emp_existing', ?, 'Proceed with deploy?', '[]', 1, 'pending', 10, 'now', '2027-01-01T00:00:00Z')",
                (TASK_ID,),
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_agent_elicitations "
                    "(id, org_id, room_id, employee_id, task_id, question, options_json, allow_free_text, status, request_seq, created_at, expires_at) "
                    "VALUES ('elc_v9_bad', 'org_existing', 'room_existing', 'emp_existing', NULL, 'Q?', '[]', 1, 'invalid_status', 11, 'now', '2027-01-01T00:00:00Z')"
                )

            # 0119: v9_webauthn_credentials per-org UNIQUE (org_id, credential_id_b64url)
            shared_cred_b64url = "cred_shared_b64url_123456"
            db.execute(
                "INSERT INTO v9_webauthn_credentials "
                "(id, org_id, user_id, credential_id_b64url, public_key_spki_b64, alg, sign_count, transports_json, label, status, created_at) "
                "VALUES ('wcred_org1', 'org_existing', 'usr_existing', ?, 'MFkwEw==', -7, 1, '[]', 'Key 1', 'active', 'now')",
                (shared_cred_b64url,),
            )
            db.execute(
                "INSERT INTO v9_webauthn_credentials "
                "(id, org_id, user_id, credential_id_b64url, public_key_spki_b64, alg, sign_count, transports_json, label, status, created_at) "
                "VALUES ('wcred_org2', 'org_second', 'usr_existing', ?, 'MFkwEw==', -7, 1, '[]', 'Key 1 Org 2', 'active', 'now')",
                (shared_cred_b64url,),
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_webauthn_credentials "
                    "(id, org_id, user_id, credential_id_b64url, public_key_spki_b64, alg, sign_count, transports_json, label, status, created_at) "
                    "VALUES ('wcred_dup', 'org_existing', 'usr_existing', ?, 'MFkwEw==', -7, 2, '[]', 'Dup', 'active', 'now')",
                    (shared_cred_b64url,),
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_webauthn_credentials "
                    "(id, org_id, user_id, credential_id_b64url, public_key_spki_b64, alg, sign_count, transports_json, label, status, created_at) "
                    "VALUES ('wcred_bad_alg', 'org_existing', 'usr_existing', 'cred_rsa_unsupported_01', 'MFkwEw==', -257, 0, '[]', 'RSA', 'active', 'now')"
                )

            # 0119: v9_taint_approval_redemptions & v9_mcp_tool_pins
            db.execute(
                "INSERT INTO v9_taint_approval_redemptions "
                "(approval_id, org_id, room_id, redeemed_kind, target_ref, redeemed_by, redeemed_at) "
                "VALUES ('rap_v9_1', 'org_existing', 'room_existing', 'taint_clear', 'tmk_1', 'usr_existing', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_taint_approval_redemptions "
                    "(approval_id, org_id, room_id, redeemed_kind, target_ref, redeemed_by, redeemed_at) "
                    "VALUES ('rap_v9_1', 'org_existing', 'room_existing', 'outbound_sync', 'wh_1', 'usr_existing', 'now')"
                )

            db.execute(
                "INSERT INTO v9_mcp_tool_pins "
                "(id, org_id, room_id, source_kind, source_id, tool_name, schema_jcs_sha256, pinned_schema_json, pinned_by, status, last_verified_at, created_at, updated_at) "
                "VALUES ('pin_v9_1', 'org_existing', 'room_existing', 'remote_mcp', 'srv_1', 'exec_sql', 'a1b2', '{}', 'usr_existing', 'active', 'now', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_mcp_tool_pins "
                    "(id, org_id, room_id, source_kind, source_id, tool_name, schema_jcs_sha256, pinned_schema_json, pinned_by, status, last_verified_at, created_at, updated_at) "
                    "VALUES ('pin_v9_dup', 'org_existing', 'room_existing', 'remote_mcp', 'srv_1', 'exec_sql', 'c3d4', '{}', 'usr_existing', 'active', 'now', 'now', 'now')"
                )

            # 0120: v9_cloud_worktrees constraints
            db.execute(
                "INSERT INTO v9_cloud_worktrees "
                "(id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name, command, network_policy, adapter, plan_tier, lease_status, status, exit_code, duration_ms, triggered_by_type, triggered_by_id, created_at) "
                "VALUES ('cwt_v9_1', 'org_existing', 'room_existing', ?, 'art_existing', 'emp_existing', 'hello-tako/roomagent', 'feat/v9', 'pnpm test', 'isolated_no_internet', 'mock', 'pro', 'verified', 'completed', 0, 120, 'employee', 'emp_existing', 'now')",
                (TASK_ID,),
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_cloud_worktrees "
                    "(id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name, command, network_policy, adapter, plan_tier, lease_status, status, exit_code, duration_ms, triggered_by_type, triggered_by_id, created_at) "
                    "VALUES ('cwt_v9_bad_net', 'org_existing', 'room_existing', NULL, NULL, 'emp_existing', 'hello-tako/roomagent', 'feat/v9', 'curl evil', 'open_internet', 'mock', 'pro', 'not_required', 'denied', 1, 0, 'employee', 'emp_existing', 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_cloud_worktrees "
                    "(id, org_id, room_id, task_id, artifact_id, employee_id, repo_slug, branch_name, command, network_policy, adapter, plan_tier, lease_status, status, exit_code, duration_ms, triggered_by_type, triggered_by_id, created_at) "
                    "VALUES ('cwt_v9_bad_tier', 'org_existing', 'room_existing', NULL, NULL, 'emp_existing', 'hello-tako/roomagent', 'feat/v9', 'pnpm test', 'isolated_no_internet', 'mock', 'free', 'not_required', 'denied', 1, 0, 'human', 'usr_existing', 'now')"
                )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_v9_n4_n5_migrations_preserve_prior_data_and_enforce_constraints(self):
        v9_n45 = [m for m in MIGRATIONS if 121 <= int(m.name[:4]) <= 126]
        self.assertEqual(len(v9_n45), 6)
        for migration in v9_n45:
            first_line = migration.read_text().splitlines()[0].strip()
            self.assertTrue(
                first_line.startswith("-- Rollback:"),
                f"{migration.name} must begin with a '-- Rollback:' header",
            )

        with database() as db:
            pre_n4 = [m for m in MIGRATIONS if int(m.name[:4]) <= 120]
            historical = [m for m in pre_n4 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_n4 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)

            db.execute(
                "INSERT INTO organizations VALUES "
                "('org_second', 'Second organization', 'active', 'usr_existing', '2026-10-08', '2026-10-08')"
            )
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, current_period_end, created_at, updated_at) "
                "VALUES ('sub_test_n45', 'usr_existing', 'org_existing', 'team_monthly', 'active', 'active', '2027-01-01', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO departments (id, org_id, name, parent_department_id, created_at) "
                "VALUES ('dept_core_01', 'org_existing', 'Core Platform', NULL, 'now')"
            )

            apply(db, v9_n45)

            # 0126 (HIGH-01): Per-org v9_model_pricing_catalog PRIMARY KEY (org_id, model_id)
            db.execute(
                "INSERT INTO v9_model_pricing_catalog "
                "(org_id, model_id, provider, tier, input_microcents_per_1m, output_microcents_per_1m, downgrade_model_id, updated_at) "
                "VALUES ('org_existing', 'gpt-5.4', 'openai', 'flagship', 500000000, 1500000000, 'gpt-5.4-mini', 'now')"
            )
            db.execute(
                "INSERT INTO v9_model_pricing_catalog "
                "(org_id, model_id, provider, tier, input_microcents_per_1m, output_microcents_per_1m, downgrade_model_id, updated_at) "
                "VALUES ('org_second', 'gpt-5.4', 'openai', 'flagship', 250000000, 1000000000, 'gpt-5.4-mini', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_model_pricing_catalog "
                    "(org_id, model_id, provider, tier, input_microcents_per_1m, output_microcents_per_1m, downgrade_model_id, updated_at) "
                    "VALUES ('org_existing', 'gpt-5.4', 'openai', 'flagship', 100, 100, NULL, 'now')"
                )

            self.assertEqual(db.execute("SELECT state FROM tasks WHERE id = ?", (TASK_ID,)).fetchone(), ("CREATED",))
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))
            self.assertEqual(
                db.execute("SELECT plan_code FROM billing_subscriptions WHERE org_id = 'org_existing'").fetchone(),
                ("team_monthly",),
            )

            # 0121: ABAC policies & capability sandboxes
            db.execute(
                "INSERT INTO v9_abac_policies "
                "(id, org_id, scope_tier, department_id, room_id, employee_id, name, effect, enforcement_mode, actions_json, conditions_json, priority, created_by, created_at, updated_at) "
                "VALUES ('v9ap_1', 'org_existing', 'department', 'dept_core_01', NULL, NULL, 'Block prod writes', 'FORBID', 'ENFORCE', '[\"*\"]', '{}', 10, 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_abac_policies "
                    "(id, org_id, scope_tier, name, effect, enforcement_mode, actions_json, conditions_json, priority, created_by, created_at, updated_at) "
                    "VALUES ('v9ap_bad', 'org_existing', 'org', 'Invalid Effect', 'ALLOW_ALL', 'ENFORCE', '[\"*\"]', '{}', 10, 'usr_existing', 'now', 'now')"
                )

            db.execute(
                "INSERT INTO v9_agent_capability_sandboxes "
                "(id, org_id, employee_id, department_id, max_data_classification, updated_by, created_at, updated_at) "
                "VALUES ('v9cs_1', 'org_existing', 'emp_existing', 'dept_core_01', 'confidential', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_agent_capability_sandboxes "
                    "(id, org_id, employee_id, max_data_classification, updated_by, created_at, updated_at) "
                    "VALUES ('v9cs_dup', 'org_existing', 'emp_existing', 'internal', 'usr_existing', 'now', 'now')"
                )

            # 0122: FinOps microcents & KMS DEKs
            db.execute(
                "INSERT INTO v9_department_budgets "
                "(id, org_id, department_id, monthly_limit_microcents, daily_limit_microcents, soft_downgrade_pct, hard_stop_pct, month_key, day_key, updated_by, updated_at) "
                "VALUES ('v9db_1', 'org_existing', 'dept_core_01', 1000000000, 100000000, 70, 100, '2026-12', '2026-12-16', 'usr_existing', 'now')"
            )
            db.execute(
                "INSERT INTO v9_org_kms_deks "
                "(id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, kek_id, status, rotate_due_at, created_at) "
                "VALUES ('dek_1', 'org_existing', 1, 'AA==', 'BB==', 'kek_v1', 'active', '2027-03-16T00:00:00Z', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_org_kms_deks "
                    "(id, org_id, dek_version, wrapped_dek_b64, wrap_iv_b64, kek_id, status, rotate_due_at, created_at) "
                    "VALUES ('dek_dup', 'org_existing', 1, 'AA==', 'BB==', 'kek_v1', 'active', '2027-03-16T00:00:00Z', 'now')"
                )

            # 0123: Ephemeral tokens, Merkle checkpoints & Break-Glass
            db.execute(
                "INSERT INTO v9_ephemeral_task_tokens "
                "(id, org_id, room_id, task_id, employee_id, issued_by_user_id, token_sha256, dpop_jkt, attenuated_scopes_json, lease_globs_json, status, expires_at, created_at) "
                "VALUES ('ett_1', 'org_existing', 'room_existing', ?, 'emp_existing', 'usr_existing', 'sha256_unique_1', 'jkt_1', '[\"room.read\"]', '[]', 'active', '2027-01-01T00:10:00Z', 'now')",
                (TASK_ID,),
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_admin_break_glass_sessions "
                    "(id, org_id, reason, scope, requested_by_admin, status, created_at) "
                    "VALUES ('bgs_bad', 'org_existing', 'Reason here', 'full_root_shell', 'admin@example.test', 'pending_countersign', 'now')"
                )

            # 0124: Linear sessions, Figma spatial pins & Remote MCP routers
            db.execute(
                "INSERT INTO v9_figma_frame_pins "
                "(id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct, comment, assignee_agent, status, created_by, created_at, updated_at) "
                "VALUES ('fpin_1', 'org_existing', 'room_existing', 'Studio Header', '412:89', 42.5, 68.0, 'Check contrast', 'Claude Code', 'open', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_figma_frame_pins "
                    "(id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct, comment, assignee_agent, status, created_by, created_at, updated_at) "
                    "VALUES ('fpin_bad', 'org_existing', 'room_existing', 'Studio Header', '412:89', 142.5, 68.0, 'Out of range', 'Claude Code', 'open', 'usr_existing', 'now', 'now')"
                )

            # 0125: OTel GenAI spans, Rubric evals & Public Room Replays
            db.execute(
                "INSERT INTO v9_otel_genai_spans "
                "(id, org_id, room_id, trace_id, span_id, parent_span_id, depth, name, operation, model, start_offset_ms, duration_ms, input_tokens, output_tokens, cost_microcents, status, attributes_json, created_at) "
                "VALUES ('osp_1', 'org_existing', 'room_existing', 'trc_1', 'sp_1', NULL, 0, 'gen_ai.chat', 'chat', 'gemini-4', 0, 120, 100, 40, 50000, 'ok', '{}', 'now')"
            )
            db.execute(
                "INSERT INTO v9_public_room_replays "
                "(id, slug, org_id, room_id, title, subtitle, pack_id, pack_name, dlp_scrubbed, merkle_root_sha256, steps_json, fork_config_json, fork_count, status, published_by, verified_at, created_at) "
                "VALUES ('rep_1', 'oauth-pkce-hardening', 'org_existing', 'room_existing', 'PKCE Replay', '', 'dev', 'Dev Pack', 1, 'sha256:abcd', '[]', '{}', 0, 'published', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v9_public_room_replays "
                    "(id, slug, org_id, room_id, title, subtitle, pack_id, pack_name, dlp_scrubbed, merkle_root_sha256, steps_json, fork_config_json, fork_count, status, published_by, verified_at, created_at) "
                    "VALUES ('rep_dup', 'oauth-pkce-hardening', 'org_existing', 'room_existing', 'Dup Slug', '', 'dev', 'Dev Pack', 1, 'sha256:abcd', '[]', '{}', 0, 'published', 'usr_existing', 'now', 'now')"
                )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_v10_h2_h3_migrations_preserve_prior_data_and_enforce_constraints(self):
        v10 = [m for m in MIGRATIONS if 127 <= int(m.name[:4]) <= 130]
        self.assertEqual(len(v10), 4)
        for migration in v10:
            first_line = migration.read_text().splitlines()[0].strip()
            self.assertTrue(
                first_line.startswith("-- Rollback:"),
                f"{migration.name} must begin with a '-- Rollback:' header",
            )

        with database() as db:
            pre_v10 = [m for m in MIGRATIONS if int(m.name[:4]) <= 126]
            historical = [m for m in pre_v10 if int(m.name[:4]) <= 10]
            upgrades = [m for m in pre_v10 if int(m.name[:4]) > 10]
            apply(db, historical)
            populate_0010(db)
            apply(db, upgrades)
            apply(db, v10)

            # Prior data preserved
            self.assertEqual(db.execute("SELECT name FROM rooms WHERE id = 'room_existing'").fetchone(), ("Existing room",))

            # 0127: Swarm runs & checkpoints
            db.execute(
                "INSERT INTO v10_swarm_runs "
                "(id, org_id, room_id, goal, topology, stage, current_round, max_rounds, total_budget_microcents, spent_microcents, created_by_type, created_by_id, created_at, updated_at) "
                "VALUES ('swm_1', 'org_existing', 'room_existing', 'Refactor auth', 'fan_out_debate_synthesize', 'fan_out', 1, 3, 50000000, 0, 'human', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v10_swarm_runs "
                    "(id, org_id, room_id, goal, topology, stage, current_round, max_rounds, total_budget_microcents, spent_microcents, created_by_type, created_by_id, created_at, updated_at) "
                    "VALUES ('swm_bad', 'org_existing', 'room_existing', 'Bad stage', 'fan_out_debate_synthesize', 'teleport', 1, 3, 50000000, 0, 'human', 'usr_existing', 'now', 'now')"
                )

            # 0128: Knowledge Graph v2
            db.execute(
                "INSERT INTO v10_kg_nodes "
                "(id, org_id, room_id, scope_level, kind, key_slug, title, content, valid_from, created_by_type, created_by_id, created_at, updated_at) "
                "VALUES ('kgn_1', 'org_existing', 'room_existing', 'org', 'architecture_adr', 'adr-001-dpop', 'Use DPoP', 'All task tokens use RFC 9449 DPoP', 'now', 'human', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v10_kg_nodes "
                    "(id, org_id, room_id, scope_level, kind, key_slug, title, content, valid_from, created_by_type, created_by_id, created_at, updated_at) "
                    "VALUES ('kgn_bad', 'org_existing', 'room_existing', 'planet', 'fact', 'k', 'T', 'C', 'now', 'human', 'usr_existing', 'now', 'now')"
                )

            # 0129: Screenplay cues & commerce connectors
            db.execute(
                "INSERT INTO v10_screenplay_cues "
                "(id, org_id, room_id, script_slug, cue_index, scene_heading, character_name, track, start_ms, end_ms, body_text, created_by, created_at, updated_at) "
                "VALUES ('cue_1', 'org_existing', 'room_existing', 'main', 1, 'INT. SERVER ROOM - NIGHT', 'ARIA', 'dialogue', 0, 2500, 'Shields are holding.', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v10_screenplay_cues "
                    "(id, org_id, room_id, script_slug, cue_index, scene_heading, character_name, track, start_ms, end_ms, body_text, created_by, created_at, updated_at) "
                    "VALUES ('cue_bad', 'org_existing', 'room_existing', 'main', 2, 'INT. LAB', 'ARIA', 'dialogue', 3000, 1000, 'End before start', 'usr_existing', 'now', 'now')"
                )

            # 0130: Compliance bundles, SIEM sinks & Watchdog incidents
            db.execute(
                "INSERT INTO v10_siem_stream_sinks "
                "(id, org_id, name, provider, endpoint_url, signing_secret_enc, min_severity_id, cursor_seq, status, created_by, created_at, updated_at) "
                "VALUES ('siem_1', 'org_existing', 'Prod Datadog', 'datadog', 'https://http-intake.logs.datadoghq.com/api/v2/logs', 'enc:v2:org_existing:1:aa:bb', 2, 0, 'active', 'usr_existing', 'now', 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v10_siem_stream_sinks "
                    "(id, org_id, name, provider, endpoint_url, signing_secret_enc, min_severity_id, cursor_seq, status, created_by, created_at, updated_at) "
                    "VALUES ('siem_bad', 'org_existing', 'Unknown SIEM', 'syslog_udp_raw', 'https://example.test', 'enc:v2:org_existing:1:aa:bb', 2, 0, 'active', 'usr_existing', 'now', 'now')"
                )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


class Populated0029UpgradeTests(unittest.TestCase):
    def test_0029_to_latest_populated_upgrade(self):
        pre_0030 = [m for m in MIGRATIONS if int(m.name[:4]) <= 29]
        from_0030 = [m for m in MIGRATIONS if int(m.name[:4]) >= 30]
        self.assertEqual(len(pre_0030), 29)
        self.assertEqual(from_0030[0].name[:4], "0030")
        self.assertGreaterEqual(int(from_0030[-1].name[:4]), 130)
        self.assertGreaterEqual(len(from_0030), 101)
        self.assertEqual(len(MIGRATIONS), len(pre_0030) + len(from_0030))

        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone(), (1,))
            db.execute(
                """CREATE TABLE IF NOT EXISTS d1_migrations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT UNIQUE,
                    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
                )"""
            )
            apply(db, pre_0030)
            for migration in pre_0030:
                db.execute("INSERT INTO d1_migrations (name) VALUES (?)", (migration.name,))

            # room_notes_fts is introduced in 0041_room_board.sql and must not exist at 0029.
            self.assertIsNone(
                db.execute("SELECT name FROM sqlite_master WHERE name = 'room_notes_fts'").fetchone()
            )

            task_alpha = "task_" + "a" * 32
            task_beta = "task_" + "b" * 32
            db.execute("BEGIN")
            db.executemany(
                "INSERT INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)",
                [
                    ("usr_alpha_owner", "Alpha Owner", "2026-12-01T00:00:00Z"),
                    ("usr_beta_owner", "Beta Owner", "2026-12-02T00:00:00Z"),
                ],
            )
            db.executemany(
                """INSERT INTO organizations
                   (id, name, status, created_by_user_id, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                [
                    ("org_alpha_0029", "Alpha Workspace", "active", "usr_alpha_owner", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"),
                    ("org_beta_0029", "Beta Workspace", "active", "usr_beta_owner", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z"),
                ],
            )
            db.executemany(
                """INSERT INTO rooms (id, org_id, name, department_id, status, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                [
                    ("room_alpha_1", "org_alpha_0029", "Alpha Core", None, "active", "2026-12-01T00:00:00Z"),
                    ("room_beta_1", "org_beta_0029", "Beta Launch", None, "active", "2026-12-02T00:00:00Z"),
                ],
            )
            db.executemany(
                """INSERT INTO tasks
                   (id, org_id, title, objective, state, creator_type, creator_id,
                    assignee_id, room_id, handoff_count, human_review_required,
                    pause_reason, version, created_at, updated_at, completion_policy, correlation_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    (task_alpha, "org_alpha_0029", "Alpha task", "Preserve alpha task", "WORKING",
                     "human", "usr_alpha_owner", None, "room_alpha_1", 0, 0, None, 1,
                     "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "NONE", "corr_" + "a" * 32),
                    (task_beta, "org_beta_0029", "Beta task", "Preserve beta task", "CREATED",
                     "human", "usr_beta_owner", None, "room_beta_1", 0, 1, None, 1,
                     "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z", "NONE", "corr_" + "b" * 32),
                ],
            )
            db.executemany(
                """INSERT INTO artifacts
                   (id, org_id, room_id, task_id, creator_type, creator_id,
                    canonical_version, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    ("art_alpha_1", "org_alpha_0029", "room_alpha_1", task_alpha, "human", "usr_alpha_owner",
                     1, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"),
                    ("art_beta_1", "org_beta_0029", "room_beta_1", task_beta, "human", "usr_beta_owner",
                     1, "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z"),
                ],
            )
            db.executemany(
                """INSERT INTO artifact_github_state
                   (artifact_id, repo_full_name, pr_number, head_sha, ci_state,
                    review_state, mergeable, lease_check, violation_paths_json, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    ("art_alpha_1", "acme-alpha/demo-repo", 101, "1" * 40, "success",
                     "approved", 1, "ok", "[]", "2026-12-01T00:00:00Z"),
                    ("art_beta_1", "acme-beta/demo-repo", 202, "2" * 40, "pending",
                     "unknown", None, "unchecked", '["src/a.ts"]', "2026-12-02T00:00:00Z"),
                ],
            )
            db.executemany(
                """INSERT INTO audit_events
                   (event_id, org_id, type, actor_type, actor_id, subject_type,
                    subject_id, seq, occurred_at, recorded_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    ("evt_alpha_0029_1", "org_alpha_0029", "task.created", "human", "usr_alpha_owner",
                     "task", task_alpha, 1, "2026-12-01T00:00:00Z", "2026-12-01T00:00:01Z"),
                    ("evt_beta_0029_1", "org_beta_0029", "artifact.created", "human", "usr_beta_owner",
                     "artifact", "art_beta_1", 1, "2026-12-02T00:00:00Z", "2026-12-02T00:00:01Z"),
                ],
            )
            db.executemany(
                """INSERT INTO room_memory
                   (id, org_id, room_id, kind, body, source_event_from, source_event_to,
                    created_by, created_at, superseded_by, command_key, supersedes)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    ("mem_alpha_active", "org_alpha_0029", "room_alpha_1", "decision",
                     "Alpha release hardening decision note", None, None, "usr_alpha_owner",
                     "2026-12-01T00:00:00Z", None, "cmd_mem_alpha_1", None),
                    ("mem_beta_active", "org_beta_0029", "room_beta_1", "fact",
                     "Beta deployment baseline fact", None, None, "usr_beta_owner",
                     "2026-12-02T00:00:00Z", None, "cmd_mem_beta_1", None),
                ],
            )
            db.executemany(
                """INSERT INTO billing_checkout_requests
                   (user_id, org_id, idempotency_key, plan_code, status, checkout_url,
                    provider_checkout_id, error_code, created_at, updated_at, seats)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    ("usr_alpha_owner", "org_alpha_0029", "chk_alpha_pending_0001", "pro_monthly",
                     "pending", None, None, None, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", 1),
                    ("usr_beta_owner", "org_beta_0029", "chk_beta_pending_0001", "team_monthly",
                     "pending", None, None, None, "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z", 3),
                ],
            )
            db.execute("COMMIT")

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

            before_gh = db.execute(
                """SELECT artifact_id, repo_full_name, pr_number, head_sha, ci_state,
                          review_state, mergeable, lease_check, violation_paths_json, updated_at
                   FROM artifact_github_state ORDER BY artifact_id"""
            ).fetchall()
            audit_cols = [c[1] for c in db.execute("PRAGMA table_info(audit_events)")]
            before_audit = db.execute(
                f"SELECT {', '.join(audit_cols)} FROM audit_events ORDER BY event_id"
            ).fetchall()
            room_cols = [c[1] for c in db.execute("PRAGMA table_info(rooms)")]
            before_rooms = db.execute(
                f"SELECT {', '.join(room_cols)} FROM rooms ORDER BY id"
            ).fetchall()

            # Apply 0030..latest inside explicit per-file BEGIN...COMMIT transactions
            # with d1_migrations ledger writes and PRAGMA foreign_keys = ON enforced.
            db.execute("PRAGMA foreign_keys = ON")
            for migration in from_0030:
                self.assertFalse(db.in_transaction, f"Unexpected open transaction before {migration.name}")
                sql = migration.read_text()
                try:
                    db.executescript(f"BEGIN;\n{sql}\n;")
                    self.assertTrue(db.in_transaction, f"{migration.name} exited transaction early")
                    self.assertEqual(
                        db.execute("PRAGMA foreign_keys").fetchone(),
                        (1,),
                        f"{migration.name} disabled PRAGMA foreign_keys",
                    )
                    db.execute("INSERT INTO d1_migrations (name) VALUES (?)", (migration.name,))
                    db.execute("COMMIT")
                except Exception as exc:
                    if db.in_transaction:
                        db.execute("ROLLBACK")
                    raise AssertionError(
                        f"Migration {migration.name} failed inside explicit transaction: {exc}"
                    ) from exc
                self.assertFalse(db.in_transaction, f"Transaction left open after {migration.name}")

            self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone(), (1,))
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(
                [r[0] for r in db.execute("SELECT name FROM d1_migrations ORDER BY id").fetchall()],
                [m.name for m in MIGRATIONS],
            )
            self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[-1])

            # room_notes_fts integrity-check and active-row backfill parity.
            db.execute("INSERT INTO room_notes_fts(room_notes_fts) VALUES('integrity-check')")
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM room_notes_fts").fetchone(),
                db.execute("SELECT COUNT(*) FROM room_memory WHERE superseded_by IS NULL").fetchone(),
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM room_notes_fts WHERE room_notes_fts MATCH 'hardening'"
                ).fetchone(),
                (1,),
            )

            # organization_human_memberships backfill parity (0032).
            self.assertEqual(
                db.execute(
                    """SELECT id, org_id, user_id, role, status, invited_by_user_id
                       FROM organization_human_memberships ORDER BY org_id"""
                ).fetchall(),
                [
                    ("hmem_alpha_0029", "org_alpha_0029", "usr_alpha_owner", "owner", "active", "usr_alpha_owner"),
                    ("hmem_beta_0029", "org_beta_0029", "usr_beta_owner", "owner", "active", "usr_beta_owner"),
                ],
            )

            # Preserved artifact_github_state (with org_id backfilled by 0030/0034),
            # audit_events, rooms, and billing_checkout_requests rows.
            self.assertEqual(
                db.execute(
                    """SELECT artifact_id, repo_full_name, pr_number, head_sha, ci_state,
                              review_state, mergeable, lease_check, violation_paths_json, updated_at
                       FROM artifact_github_state ORDER BY artifact_id"""
                ).fetchall(),
                before_gh,
            )
            self.assertEqual(
                db.execute(
                    "SELECT artifact_id, org_id FROM artifact_github_state ORDER BY artifact_id"
                ).fetchall(),
                [("art_alpha_1", "org_alpha_0029"), ("art_beta_1", "org_beta_0029")],
            )
            self.assertEqual(
                db.execute(
                    f"SELECT {', '.join(audit_cols)} FROM audit_events ORDER BY event_id"
                ).fetchall(),
                before_audit,
            )
            self.assertEqual(
                db.execute(
                    f"SELECT {', '.join(room_cols)} FROM rooms ORDER BY id"
                ).fetchall(),
                before_rooms,
            )
            self.assertEqual(
                db.execute(
                    """SELECT org_id, idempotency_key, status
                       FROM billing_checkout_requests ORDER BY org_id"""
                ).fetchall(),
                [
                    ("org_alpha_0029", "chk_alpha_pending_0001", "pending"),
                    ("org_beta_0029", "chk_beta_pending_0001", "pending"),
                ],
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    """INSERT INTO billing_checkout_requests
                       (user_id, org_id, idempotency_key, plan_code, status, created_at, updated_at, seats)
                       VALUES ('usr_alpha_owner', 'org_alpha_0029', 'chk_alpha_pending_0002',
                               'pro_monthly', 'pending', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z', 1)"""
                )
        finally:
            db.close()


class M1Migration0131Tests(unittest.TestCase):
    """Exercise 0131_unified_billing_consents_and_email_fix.sql on fresh and populated DBs."""

    @staticmethod
    def _cols(db, table):
        return {row[1] for row in db.execute(f"PRAGMA table_info({table})").fetchall()}

    def test_0131_fresh_schema_and_header(self):
        m0131 = [m for m in MIGRATIONS if m.name.startswith("0131_")]
        self.assertEqual(len(m0131), 1)
        lines = m0131[0].read_text().splitlines()
        self.assertTrue(lines[0].startswith("-- Rollback:"))
        self.assertTrue(any(line.startswith("-- Rollback notes:") for line in lines[:5]))

        with database() as db:
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 131])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertTrue(
                {
                    "status", "plan_tier", "billing_interval", "seat_quantity",
                    "current_period_start", "trial_ends_at", "trial_used_at", "first_paid_at",
                    "dunning_attempt", "next_retry_at", "pending_plan_change_json",
                    "referred_by_code", "dodo_cancel_pending", "refund_status", "dispute_status",
                }.issubset(self._cols(db, "billing_subscriptions"))
            )
            self.assertTrue(
                {"trial_used_at", "referred_by_code", "deletion_status"}.issubset(
                    self._cols(db, "organizations")
                )
            )
            self.assertTrue(
                {"trial_used_at", "terms_version", "privacy_version", "consented_at"}.issubset(
                    self._cols(db, "human_users")
                )
            )
            self.assertEqual(
                self._cols(db, "user_legal_consents"),
                {"id", "user_id", "org_id", "terms_version", "privacy_version", "source", "ip_hash", "accepted_at"},
            )
            self.assertTrue(
                {
                    "dodo_payment_id", "subtotal_cents", "tax_cents", "total_cents",
                    "currency", "receipt_url", "invoice_pdf_url", "line_items_json",
                    "refunded_cents", "refund_status", "dispute_status",
                }.issubset(self._cols(db, "w7_billing_invoices"))
            )
            self.assertEqual(
                self._cols(db, "w8_email_idempotency"),
                {"org_id", "idempotency_key", "outbox_id", "created_at"},
            )
            self.assertIn("claimed_at", self._cols(db, "w8_system_email_outbox"))
            self.assertTrue(
                {"contact_email_enc", "contact_name", "status"}.issubset(
                    self._cols(db, "w7_enterprise_leads")
                )
            )
            self.assertIn("family_id", self._cols(db, "human_cookie_sessions"))
            self.assertIn("family_id", self._cols(db, "human_sessions"))

    def test_0131_populated_upgrade_backfill_and_constraints(self):
        pre_0131 = [m for m in MIGRATIONS if int(m.name[:4]) <= 130]
        m0131 = [m for m in MIGRATIONS if int(m.name[:4]) == 131]
        self.assertEqual(len(m0131), 1)

        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in pre_0131 if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in pre_0131 if int(m.name[:4]) > 10])

            db.execute("BEGIN")
            db.executemany(
                "INSERT INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)",
                [
                    ("usr_v2_only", "V2 Owner", "2026-12-01T00:00:00Z"),
                    ("usr_free_only", "Free Owner", "2026-12-02T00:00:00Z"),
                ],
            )
            db.executemany(
                "INSERT INTO organizations (id, name, status, created_by_user_id, created_at, updated_at) "
                "VALUES (?, ?, 'active', ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                [
                    ("org_v2_paid", "V2 Paid Org", "usr_v2_only"),
                    ("org_v2_trial_null", "V2 Trial Org", "usr_v2_only"),
                    ("org_v2_dunning", "V2 Dunning Org", "usr_v2_only"),
                    ("org_v2_cancelled", "V2 Cancelled Org", "usr_v2_only"),
                    ("org_v2_business", "V2 Business Org", "usr_v2_only"),
                    ("org_v2_free_clean", "V2 Clean Free Org", "usr_free_only"),
                    ("org_v2_free_trialed", "V2 Trialed Free Org", "usr_free_only"),
                    ("org_v1_only", "V1 Only Org", "usr_existing"),
                    ("org_v2_dup_sub", "V2 Dup Sub Org", "usr_v2_only"),
                ],
            )
            db.execute(
                "INSERT INTO billing_customers (user_id, dodo_customer_id, created_at, updated_at) "
                "VALUES ('usr_v2_only', 'cus_v2_owner_001', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')"
            )
            # Existing dual-written v1 + v2 row for org_existing
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, "
                " current_period_end, created_at, updated_at, seats, dodo_customer_id, cancel_at_period_end) "
                "VALUES ('sub_v1_existing', 'usr_existing', 'org_existing', 'team_yearly', 'active', 'active', "
                "        '2027-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z', 4, 'cus_v1_001', 1)"
            )
            db.execute(
                "INSERT INTO billing_subscriptions "
                "(dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, "
                " current_period_end, created_at, updated_at, seats, grace_until, cancel_at_period_end) "
                "VALUES ('sub_v1_only_grace', 'usr_existing', 'org_v1_only', 'pro_monthly', 'on_hold', 'grace', "
                "        '2026-12-10T00:00:00Z', '2026-11-10T00:00:00Z', '2026-12-10T00:00:00Z', 1, '2026-12-17T00:00:00Z', 0)"
            )
            db.executemany(
                "INSERT INTO w7_billing_subscriptions_v2 "
                "(org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status, "
                " trial_started_at, trial_ends_at, paid_started_at, current_period_start, current_period_end, "
                " dunning_attempt, next_retry_at, cancel_at_period_end, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        "org_existing", "sub_v1_existing", "team", "yearly", 4, "active",
                        "2026-11-15T00:00:00Z", "2026-11-29T00:00:00Z", "2026-12-01T00:00:00Z",
                        "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z", 0, None, 1, "2026-12-10T00:00:00Z",
                    ),
                    (
                        "org_v2_paid", "sub_v2_paid_001", "team", "monthly", 5, "active",
                        "2026-11-01T00:00:00Z", "2026-11-15T00:00:00Z", "2026-11-15T00:00:00Z",
                        "2026-12-15T00:00:00Z", "2027-01-15T00:00:00Z", 0, None, 0, "2026-12-15T00:00:00Z",
                    ),
                    (
                        "org_v2_trial_null", None, "pro", "monthly", 1, "trialing",
                        "2026-12-10T00:00:00Z", "2026-12-24T00:00:00Z", None,
                        "2026-12-10T00:00:00Z", None, 0, None, 0, "2026-12-10T00:00:00Z",
                    ),
                    (
                        "org_v2_dunning", "sub_v2_dun_001", "pro", "yearly", 1, "dunning",
                        None, None, "2026-01-01T00:00:00Z",
                        "2026-12-01T00:00:00Z", "2026-12-16T00:00:00Z", 2, "2026-12-21T00:00:00Z", 0, "2026-12-16T00:00:00Z",
                    ),
                    (
                        "org_v2_cancelled", "sub_v2_can_001", "pro", "monthly", 1, "cancelled",
                        None, None, "2026-10-01T00:00:00Z",
                        "2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z", 0, None, 1, "2026-11-01T00:00:00Z",
                    ),
                    (
                        "org_v2_business", "sub_v2_biz_001", "business", "yearly", 12, "refunded",
                        None, None, "2026-12-01T00:00:00Z",
                        "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z", 0, None, 0, "2026-12-05T00:00:00Z",
                    ),
                    (
                        "org_v2_free_clean", None, "free", "monthly", 1, "free",
                        None, None, None, None, None, 0, None, 0, "2026-12-02T00:00:00Z",
                    ),
                    (
                        "org_v2_free_trialed", None, "free", "monthly", 1, "free",
                        "2026-11-20T00:00:00Z", "2026-12-04T00:00:00Z", None,
                        None, None, 0, None, 0, "2026-12-04T00:00:00Z",
                    ),
                    (
                        "org_v2_dup_sub", "sub_v1_only_grace", "pro", "monthly", 1, "active",
                        None, None, None, None, None, 0, None, 0, "2026-12-11T00:00:00Z",
                    ),
                ],
            )
            db.executemany(
                "INSERT INTO w7_billing_invoices "
                "(id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, "
                " amount_cents, currency, status, reason, refunded_cents, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', ?, 'subscription', ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                [
                    ("inv_0131_paid", "org_existing", "dodo_inv_001", "team", "yearly", 4, 80000, "paid", 0),
                    ("inv_0131_ref", "org_v2_business", "dodo_inv_002", "business", "yearly", 12, 240000, "refunded", 240000),
                    ("inv_0131_null", "org_v2_paid", None, "team", "monthly", 5, 10000, "paid", 2000),
                ],
            )
            db.execute(
                "INSERT INTO w8_system_email_outbox "
                "(id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name, "
                " from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at) "
                "VALUES ('eml_0131_1', 'org_existing', 'welcome', 'en', 'rhash_1', 'dry_run', 'dry_run', "
                "        'mail.kumiro.example', 'Welcome', 'Hello', '<p>Hello</p>', 'idem_existing_1', NULL, '2026-12-12T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO human_cookie_sessions "
                "(session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at) "
                "VALUES (?, 'org_existing', 'usr_existing', 'placeholder_csrf_hash', NULL, '2026-12-12T00:00:00Z', NULL)",
                ("c" * 64,),
            )
            db.execute(
                "INSERT INTO human_sessions "
                "(id, org_id, user_id, token_hash, expires_at, revoked_at, created_at) "
                "VALUES ('hses_0131_1', 'org_existing', 'usr_existing', 'placeholder_sess_hash', '2027-01-01T00:00:00Z', NULL, '2026-12-12T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO w7_enterprise_leads "
                "(id, org_id, contact_email_hash, company_name, requested_seats, region_preference, notes, created_at) "
                "VALUES ('lead_0131_1', 'org_existing', 'ehash_1', 'Example Corp', 50, 'auto', 'Need SSO', '2026-12-12T00:00:00Z')"
            )
            db.execute("COMMIT")

            # Apply 0131 inside an explicit transaction with PRAGMA foreign_keys = ON.
            db.executescript(f"BEGIN;\n{m0131[0].read_text()}\n;")
            self.assertTrue(db.in_transaction)
            self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone(), (1,))
            db.execute("COMMIT")

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])

            # Existing v1 row normalized + enriched from matching v2 row without duplication.
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM billing_subscriptions WHERE org_id = 'org_existing'"
                ).fetchone(),
                (1,),
            )
            self.assertEqual(
                db.execute(
                    "SELECT status, plan_tier, billing_interval, seat_quantity, trial_used_at, first_paid_at, current_period_start "
                    "FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_v1_existing'"
                ).fetchone(),
                (
                    "active", "team", "yearly", 4,
                    "2026-11-15T00:00:00Z", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z",
                ),
            )

            # v2-only rows backfilled cleanly; pristine free skipped; colliding sub_id ignored.
            self.assertEqual(
                db.execute(
                    "SELECT dodo_subscription_id, plan_code, plan_tier, billing_interval, seats, seat_quantity, "
                    "       status, entitlement_status, dodo_customer_id, first_paid_at "
                    "FROM billing_subscriptions WHERE org_id = 'org_v2_paid'"
                ).fetchone(),
                (
                    "sub_v2_paid_001", "team_monthly", "team", "monthly", 5, 5,
                    "active", "active", "cus_v2_owner_001", "2026-11-15T00:00:00Z",
                ),
            )
            self.assertEqual(
                db.execute(
                    "SELECT dodo_subscription_id, plan_code, status, entitlement_status, trial_used_at, trial_ends_at "
                    "FROM billing_subscriptions WHERE org_id = 'org_v2_trial_null'"
                ).fetchone(),
                (
                    "legacy_v2:org_v2_trial_null", "pro_monthly", "trialing", "active",
                    "2026-12-10T00:00:00Z", "2026-12-24T00:00:00Z",
                ),
            )
            self.assertEqual(
                db.execute(
                    "SELECT plan_code, status, entitlement_status, dunning_attempt, next_retry_at, grace_until "
                    "FROM billing_subscriptions WHERE org_id = 'org_v2_dunning'"
                ).fetchone(),
                (
                    "pro_yearly", "past_due", "grace", 2, "2026-12-21T00:00:00Z", "2026-12-21T00:00:00Z",
                ),
            )
            self.assertEqual(
                db.execute(
                    "SELECT status, provider_status, entitlement_status, cancel_at_period_end "
                    "FROM billing_subscriptions WHERE org_id = 'org_v2_cancelled'"
                ).fetchone(),
                ("canceled", "cancelled", "revoked", 1),
            )
            self.assertEqual(
                db.execute(
                    "SELECT plan_code, plan_tier, status, refund_status, seat_quantity "
                    "FROM billing_subscriptions WHERE org_id = 'org_v2_business'"
                ).fetchone(),
                ("team_yearly", "business", "refunded", "succeeded", 12),
            )
            self.assertIsNone(
                db.execute(
                    "SELECT 1 FROM billing_subscriptions WHERE org_id = 'org_v2_free_clean'"
                ).fetchone()
            )
            self.assertEqual(
                db.execute(
                    "SELECT status, trial_used_at FROM billing_subscriptions WHERE org_id = 'org_v2_free_trialed'"
                ).fetchone(),
                ("free", "2026-11-20T00:00:00Z"),
            )
            self.assertEqual(
                db.execute(
                    "SELECT status, plan_tier, billing_interval FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_v1_only_grace'"
                ).fetchone(),
                ("past_due", "pro", "monthly"),
            )
            self.assertIsNone(
                db.execute(
                    "SELECT 1 FROM billing_subscriptions WHERE org_id = 'org_v2_dup_sub'"
                ).fetchone()
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "UPDATE billing_subscriptions SET status = 'invalid_status' WHERE org_id = 'org_existing'"
                )

            # trial_used_at backfilled onto organizations and human_users.
            self.assertEqual(
                db.execute("SELECT trial_used_at FROM organizations WHERE id = 'org_v2_trial_null'").fetchone(),
                ("2026-12-10T00:00:00Z",),
            )
            self.assertEqual(
                db.execute("SELECT trial_used_at FROM organizations WHERE id = 'org_v2_free_clean'").fetchone(),
                (None,),
            )
            self.assertEqual(
                db.execute("SELECT trial_used_at FROM human_users WHERE id = 'usr_v2_only'").fetchone(),
                ("2026-11-01T00:00:00Z",),
            )

            # w7_billing_invoices preserved, refund_status mapped, widened status CHECK, partial UNIQUE index.
            self.assertEqual(
                db.execute(
                    "SELECT id, refund_status FROM w7_billing_invoices ORDER BY id"
                ).fetchall(),
                [("inv_0131_null", "partial"), ("inv_0131_paid", "none"), ("inv_0131_ref", "succeeded")],
            )
            db.execute(
                "INSERT INTO w7_billing_invoices "
                "(id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, "
                " amount_cents, currency, status, reason, refunded_cents, created_at, updated_at, dodo_payment_id) "
                "VALUES ('inv_0131_proc', 'org_existing', NULL, 'pro', 'monthly', 1, 800, 'USD', "
                "        'processing', 'subscription', 0, '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', 'pay_unique_01')"
            )
            # Duplicate NULL dodo_payment_id is allowed.
            db.execute(
                "INSERT INTO w7_billing_invoices "
                "(id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, "
                " amount_cents, currency, status, reason, refunded_cents, created_at, updated_at, dodo_payment_id) "
                "VALUES ('inv_0131_null_pay_2', 'org_existing', NULL, 'pro', 'monthly', 1, 800, 'USD', "
                "        'failed', 'subscription', 0, '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', NULL)"
            )
            # Duplicate non-NULL dodo_payment_id is rejected by idx_w7_inv_dodo_payment.
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w7_billing_invoices "
                    "(id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, "
                    " amount_cents, currency, status, reason, refunded_cents, created_at, updated_at, dodo_payment_id) "
                    "VALUES ('inv_0131_dup_pay', 'org_v2_paid', NULL, 'pro', 'monthly', 1, 800, 'USD', "
                    "        'paid', 'subscription', 0, '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', 'pay_unique_01')"
                )

            # w8_email_idempotency backfilled; outbox accepts 'pending', new templates, and same key across orgs.
            self.assertEqual(
                db.execute(
                    "SELECT org_id, idempotency_key, outbox_id FROM w8_email_idempotency"
                ).fetchall(),
                [("org_existing", "idem_existing_1", "eml_0131_1")],
            )
            db.execute(
                "INSERT INTO w8_system_email_outbox "
                "(id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name, "
                " from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at) "
                "VALUES ('eml_0131_cross', 'org_v2_paid', 'invoice_receipt', 'vi', 'rhash_2', 'pending', 'cloudflare', "
                "        'mail.kumiro.example', 'Receipt', 'Paid', '<p>Paid</p>', 'idem_existing_1', NULL, "
                "        '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w8_system_email_outbox "
                    "(id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name, "
                    " from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at) "
                    "VALUES ('eml_0131_same_dup', 'org_existing', 'welcome', 'en', 'rhash_1', 'pending', 'cloudflare', "
                    "        'mail.kumiro.example', 'Dup', 'Dup', '<p>Dup</p>', 'idem_existing_1', NULL, '2026-12-17T00:00:00Z')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "UPDATE w8_system_email_outbox SET delivery_mode = 'bogus_mode' WHERE id = 'eml_0131_1'"
                )

            # Existing lead + sessions preserved with new defaults.
            self.assertEqual(
                db.execute(
                    "SELECT status, contact_email_enc, contact_name FROM w7_enterprise_leads WHERE id = 'lead_0131_1'"
                ).fetchone(),
                ("new", None, None),
            )
            self.assertEqual(
                db.execute("SELECT family_id FROM human_cookie_sessions WHERE session_id = ?", ("c" * 64,)).fetchone(),
                (None,),
            )
            self.assertEqual(
                db.execute("SELECT family_id FROM human_sessions WHERE id = 'hses_0131_1'").fetchone(),
                (None,),
            )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[131])
        finally:
            db.close()


class M2Migration0132And0133Tests(unittest.TestCase):
    """Exercise 0132 and 0133 on fresh and populated DBs."""

    @staticmethod
    def _cols(db, table):
        return {row[1] for row in db.execute(f"PRAGMA table_info({table})").fetchall()}

    def test_0132_and_0133_fresh_schema_and_headers(self):
        m0132 = [m for m in MIGRATIONS if m.name == "0132_agent_metadata_and_knock_pair.sql"]
        m0133 = [m for m in MIGRATIONS if m.name == "0133_chat_experience_and_runner_v2.sql"]
        self.assertEqual(len(m0132), 1)
        self.assertEqual(len(m0133), 1)

        text_0132 = m0132[0].read_text()
        text_0133 = m0133[0].read_text()
        for text in (text_0132, text_0133):
            lines = text.splitlines()
            self.assertTrue(lines[0].startswith("-- Rollback:"))
            self.assertTrue(any(line.startswith("-- Rollback notes:") for line in lines[:5]))
        self.assertIn(
            "INSERT INTO room_message_search_index(room_message_search_index) VALUES('rebuild');",
            text_0133,
        )

        with database() as db:
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 133])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertTrue(
                {
                    "agent_kind", "client_kind", "template_id", "avatar_key", "owner_user_id",
                    "is_guest", "moderation_mode", "verified_email", "description", "system_prompt",
                }.issubset(self._cols(db, "employees"))
            )
            self.assertIn("room_id", self._cols(db, "gateway_tokens"))
            self.assertTrue(
                {
                    "provider_preset", "custom_headers_enc", "tools_enabled",
                    "allowed_tools_json", "monthly_budget_cents",
                    "use_max_completion_tokens", "send_stream_options",
                }.issubset(self._cols(db, "hosted_agent_runners"))
            )
            for table in (
                "v11_room_invites",
                "v11_pair_claims",
                "v11_pending_agent_messages",
                "room_message_reactions",
                "room_human_read_receipts",
                "room_message_search_index",
                "task_comments",
            ):
                self.assertIsNotNone(
                    db.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
                        (table,),
                    ).fetchone(),
                    f"missing table {table}",
                )
            for index in (
                "idx_gateway_tokens_org_room",
                "idx_v11_room_invites_lookup",
                "idx_v11_pair_claims_lookup",
                "idx_v11_pending_msgs_lookup",
                "idx_room_msg_reactions_lookup",
                "idx_room_human_read_receipts_user",
                "idx_task_comments_lookup",
            ):
                self.assertIsNotNone(
                    db.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?",
                        (index,),
                    ).fetchone(),
                    f"missing index {index}",
                )

    def test_0132_and_0133_populated_upgrade_and_fts5_trigram(self):
        pre_0132 = [m for m in MIGRATIONS if int(m.name[:4]) <= 131]
        m0132 = next(m for m in MIGRATIONS if m.name == "0132_agent_metadata_and_knock_pair.sql")
        m0133 = next(m for m in MIGRATIONS if m.name == "0133_chat_experience_and_runner_v2.sql")

        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in pre_0132 if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in pre_0132 if int(m.name[:4]) > 10])

            db.execute(
                "INSERT INTO gateway_tokens "
                "(id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash, created_at) "
                "VALUES ('tok_0132_legacy', 'org_existing', 'employee', 'emp_existing', 'bot_pat', "
                "'pref_0132', ?, '2026-12-17T00:00:00Z')",
                ("a" * 64,),
            )
            db.execute(
                "INSERT INTO hosted_agent_runners "
                "(id, org_id, employee_id, provider, model, api_key_enc, api_key_hint, "
                " system_prompt, max_tokens, monthly_budget_cents, status, created_by_user_id, "
                " created_at, updated_at) "
                "VALUES ('run_0133_legacy', 'org_existing', 'emp_existing', 'openai', 'gpt-4o-mini', "
                " 'enc:v2:placeholder', '****', 'Be helpful', 512, 750, 'active', 'usr_existing', "
                " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
            )

            db.executescript(f"BEGIN;\n{m0132.read_text()}\n;")
            db.execute("COMMIT")
            db.executescript(f"BEGIN;\n{m0133.read_text()}\n;")
            db.execute("COMMIT")

            self.assertEqual(
                db.execute(
                    "SELECT agent_kind, is_guest, moderation_mode, verified_email, description, system_prompt "
                    "FROM employees WHERE id = 'emp_existing'"
                ).fetchone(),
                ("custom", 0, "auto", None, None, None),
            )
            self.assertEqual(
                db.execute("SELECT room_id FROM gateway_tokens WHERE id = 'tok_0132_legacy'").fetchone(),
                (None,),
            )
            self.assertEqual(
                db.execute(
                    "SELECT provider_preset, custom_headers_enc, tools_enabled, allowed_tools_json, "
                    "monthly_budget_cents, use_max_completion_tokens, send_stream_options "
                    "FROM hosted_agent_runners WHERE id = 'run_0133_legacy'"
                ).fetchone(),
                (None, None, 0, "[]", 750, 0, 1),
            )

            # CHECK constraint enforcement.
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "UPDATE employees SET moderation_mode = 'invalid' WHERE id = 'emp_existing'"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "UPDATE hosted_agent_runners SET tools_enabled = 2 WHERE id = 'run_0133_legacy'"
                )

            # FTS5 trigram search and guarded delete.
            db.executemany(
                "INSERT INTO room_message_search_index(room_id, org_id, seq, body) VALUES (?, ?, ?, ?)",
                [
                    ("room_existing", "org_existing", 1, "Xin chào cả phòng"),
                    ("room_existing", "org_existing", 2, "Ready to deploy tonight"),
                    ("room_existing", "org_existing", 3, "日本語テスト開始"),
                ],
            )
            for term, expected_seq in (("Xin chào", 1), ("deploy", 2), ("日本語テスト", 3)):
                hits = db.execute(
                    "SELECT seq FROM room_message_search_index "
                    "WHERE room_message_search_index MATCH ? AND org_id = 'org_existing'",
                    (f'"{term}"',),
                ).fetchall()
                self.assertEqual(hits, [(expected_seq,)], f"trigram mismatch for {term}")

            db.execute(
                "DELETE FROM room_message_search_index WHERE org_id = 'org_existing' "
                "AND EXISTS (SELECT 1 FROM organizations WHERE id = 'org_existing')"
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM room_message_search_index").fetchone(),
                (0,),
            )
            db.execute(
                "INSERT INTO room_message_search_index(room_message_search_index) VALUES('integrity-check')"
            )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[133])
        finally:
            db.close()


class M3Migration0134Tests(unittest.TestCase):
    """Exercise 0134 on fresh and populated DBs."""

    MIGRATION_NAME = "0134_mcp_events_and_standard_webhooks.sql"

    @staticmethod
    def _cols(db, table):
        return {row[1] for row in db.execute(f"PRAGMA table_info({table})").fetchall()}

    @staticmethod
    def _index_cols(db, index_name):
        return [row[2] for row in db.execute(f"PRAGMA index_info({index_name})").fetchall()]

    @staticmethod
    def _non_comment_sql(text):
        return "\n".join(
            line for line in text.splitlines() if not line.lstrip().startswith("--")
        )

    def test_0134_fresh_schema_and_headers(self):
        matches = [m for m in MIGRATIONS if m.name == self.MIGRATION_NAME]
        self.assertEqual(len(matches), 1)
        text = matches[0].read_text()
        lines = text.splitlines()
        self.assertTrue(lines[0].startswith("-- Rollback:"))
        self.assertTrue(any(line.startswith("-- Rollback notes:") for line in lines[:5]))

        sql_body = self._non_comment_sql(text).upper()
        self.assertNotIn("BEGIN", sql_body)
        self.assertNotIn("COMMIT", sql_body)
        self.assertNotIn("PRAGMA FOREIGN_KEYS", sql_body)

        with database() as db:
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 134])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])

            self.assertEqual(
                self._cols(db, "agent_push_targets"),
                {
                    "id", "org_id", "employee_id", "kind", "url", "signing_secret",
                    "status", "consecutive_failures", "created_by_user_id",
                    "created_at", "updated_at", "signature_format", "subscription_id",
                    "events_json", "challenge_verified_at", "refresh_before",
                },
            )
            self.assertIsNone(
                db.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_push_targets_new'"
                ).fetchone()
            )
            self.assertEqual(
                self._index_cols(db, "agent_push_targets_emp_idx"),
                ["org_id", "employee_id", "status"],
            )

            self.assertEqual(
                self._cols(db, "v11_mcp_event_subscriptions"),
                {
                    "id", "org_id", "room_id", "employee_id", "client_id", "callback_url",
                    "secret_enc", "events_json", "status", "refresh_before",
                    "created_at", "updated_at",
                },
            )
            self.assertEqual(
                self._index_cols(db, "idx_v11_mcp_event_subs_lookup"),
                ["org_id", "room_id", "status"],
            )
            self.assertEqual(
                self._index_cols(db, "idx_v11_mcp_event_subs_emp"),
                ["org_id", "employee_id", "status"],
            )

            # Seed minimal parents on a clean DB to verify valid/invalid inserts.
            db.execute(
                "INSERT INTO human_users (id, display_name, created_at) "
                "VALUES ('usr_0134', 'Owner', '2026-12-17T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO organizations (id, name, status, created_by_user_id, created_at, updated_at) "
                "VALUES ('org_0134', 'Org 0134', 'active', 'usr_0134', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO employees (id, org_id, display_name, status, created_at, updated_at) "
                "VALUES ('emp_0134', 'org_0134', 'Agent', 'active', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO agent_push_targets "
                "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                " created_at, updated_at, signature_format) "
                "VALUES ('apt_sw', 'org_0134', 'emp_0134', 'standard_webhooks', "
                " 'https://hooks.kumiro.example/sw', 'enc:v2:placeholder', 'usr_0134', "
                " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', 'standard_webhooks')"
            )
            db.execute(
                "INSERT INTO agent_push_targets "
                "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                " created_at, updated_at, subscription_id) "
                "VALUES ('apt_mcp', 'org_0134', 'emp_0134', 'mcp_event', "
                " 'https://hooks.kumiro.example/mcp', 'enc:v2:placeholder', 'usr_0134', "
                " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', 'sub_0134_1')"
            )
            self.assertEqual(
                db.execute(
                    "SELECT signature_format, events_json FROM agent_push_targets WHERE id = 'apt_mcp'"
                ).fetchone(),
                ("kumiro_v1", '["message.mentioned","task.assigned"]'),
            )
            db.execute(
                "INSERT INTO v11_mcp_event_subscriptions "
                "(id, org_id, room_id, employee_id, client_id, callback_url, secret_enc, "
                " events_json, refresh_before, created_at, updated_at) "
                "VALUES ('sub_0134_1', 'org_0134', 'room_0134', 'emp_0134', 'https://client.kumiro.example', "
                " 'https://hooks.kumiro.example/mcp', 'enc:v2:placeholder', "
                " '[\"room.message.mentioned\"]', '2026-12-18T00:00:00Z', "
                " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
            )
            self.assertEqual(
                db.execute(
                    "SELECT status FROM v11_mcp_event_subscriptions WHERE id = 'sub_0134_1'"
                ).fetchone(),
                ("active",),
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE agent_push_targets SET kind = 'invalid_kind' WHERE id = 'apt_sw'")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE agent_push_targets SET signature_format = 'legacy_v0' WHERE id = 'apt_sw'")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE agent_push_targets SET status = 'broken' WHERE id = 'apt_sw'")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE v11_mcp_event_subscriptions SET status = 'deleted' WHERE id = 'sub_0134_1'")

    def test_0134_populated_upgrade_preserves_push_targets(self):
        pre_0134 = [m for m in MIGRATIONS if int(m.name[:4]) <= 133]
        m0134 = next(m for m in MIGRATIONS if m.name == self.MIGRATION_NAME)

        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in pre_0134 if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in pre_0134 if int(m.name[:4]) > 10])

            db.execute(
                "INSERT INTO agent_push_targets "
                "(id, org_id, employee_id, kind, url, signing_secret, status, "
                " consecutive_failures, created_by_user_id, created_at, updated_at) "
                "VALUES ('apt_legacy_1', 'org_existing', 'emp_existing', 'webhook', "
                " 'https://legacy.kumiro.example/hook', 'enc:v2:legacy-placeholder', 'active', "
                " 2, 'usr_existing', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO agent_push_targets "
                "(id, org_id, employee_id, kind, url, signing_secret, status, "
                " consecutive_failures, created_by_user_id, created_at, updated_at) "
                "VALUES ('apt_legacy_2', 'org_existing', 'emp_existing', 'a2a_push', "
                " 'https://legacy.kumiro.example/a2a', 'enc:v2:legacy-a2a', 'paused', "
                " 0, 'usr_existing', '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z')"
            )

            db.executescript(f"BEGIN;\n{m0134.read_text()}\n;")
            db.execute("COMMIT")

            self.assertEqual(
                db.execute(
                    "SELECT id, org_id, employee_id, kind, url, signing_secret, status, "
                    "consecutive_failures, created_by_user_id, created_at, updated_at, "
                    "signature_format, subscription_id, events_json, challenge_verified_at, refresh_before "
                    "FROM agent_push_targets ORDER BY id"
                ).fetchall(),
                [
                    (
                        "apt_legacy_1", "org_existing", "emp_existing", "webhook",
                        "https://legacy.kumiro.example/hook", "enc:v2:legacy-placeholder", "active",
                        2, "usr_existing", "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z",
                        "kumiro_v1", None, '["message.mentioned","task.assigned"]', None, None,
                    ),
                    (
                        "apt_legacy_2", "org_existing", "emp_existing", "a2a_push",
                        "https://legacy.kumiro.example/a2a", "enc:v2:legacy-a2a", "paused",
                        0, "usr_existing", "2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z",
                        "kumiro_v1", None, '["message.mentioned","task.assigned"]', None, None,
                    ),
                ],
            )

            # UNIQUE (org_id, employee_id, url) is preserved after rebuild.
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO agent_push_targets "
                    "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                    " created_at, updated_at) "
                    "VALUES ('apt_dup', 'org_existing', 'emp_existing', 'webhook', "
                    " 'https://legacy.kumiro.example/hook', 'enc:v2:dup', 'usr_existing', "
                    " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
                )

            # Foreign keys to organizations and employees are preserved after rebuild.
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO agent_push_targets "
                    "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                    " created_at, updated_at) "
                    "VALUES ('apt_bad_emp', 'org_existing', 'emp_missing', 'webhook', "
                    " 'https://legacy.kumiro.example/bad', 'enc:v2:bad', 'usr_existing', "
                    " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
                )

            # New kinds and metadata columns work cleanly.
            for idx, (kind, sig_fmt, sub_id) in enumerate(
                (
                    ("standard_webhooks", "standard_webhooks", None),
                    ("mcp_event", "standard_webhooks", "sub_m3_active"),
                ),
                start=1,
            ):
                db.execute(
                    "INSERT INTO agent_push_targets "
                    "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                    " created_at, updated_at, signature_format, subscription_id, events_json, "
                    " challenge_verified_at, refresh_before) "
                    "VALUES (?, 'org_existing', 'emp_existing', ?, ?, 'enc:v2:new', 'usr_existing', "
                    " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', ?, ?, '[\"task.assigned\"]', "
                    " '2026-12-17T00:00:01Z', '2026-12-24T00:00:00Z')",
                    (f"apt_new_{idx}", kind, f"https://new.kumiro.example/{idx}", sig_fmt, sub_id),
                )

            # Invalid CHECK values rejected.
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO agent_push_targets "
                    "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                    " created_at, updated_at) "
                    "VALUES ('apt_bad_kind', 'org_existing', 'emp_existing', 'unknown', "
                    " 'https://new.kumiro.example/bad-kind', 'enc:v2:x', 'usr_existing', "
                    " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO agent_push_targets "
                    "(id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, "
                    " created_at, updated_at, signature_format) "
                    "VALUES ('apt_bad_sig', 'org_existing', 'emp_existing', 'webhook', "
                    " 'https://new.kumiro.example/bad-sig', 'enc:v2:x', 'usr_existing', "
                    " '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z', 'bogus_fmt')"
                )

            # v11_mcp_event_subscriptions accepts all 4 valid statuses and rejects invalid ones.
            for status in ("active", "paused", "revoked", "expired"):
                db.execute(
                    "INSERT INTO v11_mcp_event_subscriptions "
                    "(id, org_id, room_id, employee_id, client_id, callback_url, secret_enc, "
                    " events_json, status, refresh_before, created_at, updated_at) "
                    "VALUES (?, 'org_existing', 'room_existing', 'emp_existing', NULL, "
                    " 'https://new.kumiro.example/cb', 'enc:v2:sub', '[\"room.message.created\"]', "
                    " ?, '2026-12-24T00:00:00Z', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')",
                    (f"sub_m3_{status}", status),
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v11_mcp_event_subscriptions "
                    "(id, org_id, room_id, employee_id, callback_url, secret_enc, "
                    " events_json, status, refresh_before, created_at, updated_at) "
                    "VALUES ('sub_m3_bad', 'org_existing', 'room_existing', 'emp_existing', "
                    " 'https://new.kumiro.example/cb', 'enc:v2:sub', '[\"room.message.created\"]', "
                    " 'pending', '2026-12-24T00:00:00Z', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
                )

            self.assertEqual(
                db.execute(
                    "SELECT id FROM v11_mcp_event_subscriptions "
                    "WHERE org_id = 'org_existing' AND room_id = 'room_existing' AND status = 'active'"
                ).fetchall(),
                [("sub_m3_active",)],
            )
            self.assertEqual(
                self._index_cols(db, "agent_push_targets_emp_idx"),
                ["org_id", "employee_id", "status"],
            )
            self.assertEqual(
                self._index_cols(db, "idx_v11_mcp_event_subs_lookup"),
                ["org_id", "room_id", "status"],
            )
            self.assertEqual(
                self._index_cols(db, "idx_v11_mcp_event_subs_emp"),
                ["org_id", "employee_id", "status"],
            )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[134])
        finally:
            db.close()

    def test_0135_email_to_room_and_unified_bridges(self) -> None:
        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in MIGRATIONS[:134] if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in MIGRATIONS[:134] if int(m.name[:4]) > 10])

            apply(db, [MIGRATIONS[134]])

            db.execute(
                "INSERT INTO v11_room_email_channels "
                "(id, org_id, room_id, employee_id, route_local_part, route_hmac, "
                " external_email, external_email_lower, direction, moderation_mode, status, "
                " created_by_user_id, created_at, updated_at) "
                "VALUES ('emc_1', 'org_existing', 'room_existing', 'emp_existing', 'r_room135.abcdef0123456789', "
                " 'abcdef0123456789', 'Agent@Example.com', 'agent@example.com', 'bidirectional', "
                " 'post_directly', 'active', 'usr_existing', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO v11_email_inbound_dedupe "
                "(org_id, room_id, channel_id, message_id_hash, from_email_lower, status, received_at) "
                "VALUES ('org_existing', 'room_existing', 'emc_1', 'msg_hash_1', 'agent@example.com', "
                " 'accepted', '2026-12-22T00:01:00Z')"
            )
            db.execute(
                "INSERT INTO v11_email_outbound_log "
                "(id, org_id, room_id, channel_id, employee_id, trigger_seq, event_id, "
                " to_email, subject, loop_depth, status, created_at) "
                "VALUES ('emo_1', 'org_existing', 'room_existing', 'emc_1', 'emp_existing', 1, 'evt_1', "
                " 'agent@example.com', 'Re: Room 135', 1, 'sent', '2026-12-22T00:02:00Z')"
            )
            db.execute(
                "INSERT INTO v14_agent_turn_runs "
                "(id, org_id, room_id, employee_id, trigger_seq, trigger_event_id, status, "
                " autopilot_mode, step_count, max_steps, created_at, updated_at) "
                "VALUES ('aturn_1', 'org_existing', 'room_existing', 'emp_existing', 1, 'evt_1', 'waiting_decision', "
                " 'L2', 3, 15, '2026-12-22T00:03:00Z', '2026-12-22T00:03:00Z')"
            )
            db.execute(
                "INSERT INTO v14_budget_reservations "
                "(id, org_id, room_id, employee_id, source_kind, source_ref_id, period_key, "
                " provider, model, pricing_unknown, reserved_cents, settled_cents, status, "
                " created_at, updated_at) "
                "VALUES ('bres_1', 'org_existing', 'room_existing', 'emp_existing', 'agent_turn', 'aturn_1', "
                " '2026-12', 'openai_compatible', 'Qwen3-32B', 0, 1.25, 0.5, 'settled', "
                " '2026-12-22T00:03:00Z', '2026-12-22T00:03:05Z')"
            )

            # Reject invalid CHECK constraints
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v11_room_email_channels "
                    "(id, org_id, room_id, employee_id, route_local_part, route_hmac, "
                    " external_email, external_email_lower, direction, created_by_user_id, created_at, updated_at) "
                    "VALUES ('emc_bad', 'org_existing', 'room_existing', 'emp_existing', 'r_bad.1234', '1234', "
                    " 'bad@example.com', 'bad@example.com', 'invalid_dir', 'usr_existing', "
                    " '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_agent_turn_runs "
                    "(id, org_id, room_id, employee_id, trigger_seq, trigger_event_id, status, "
                    " autopilot_mode, max_steps, created_at, updated_at) "
                    "VALUES ('aturn_bad', 'org_existing', 'room_existing', 'emp_existing', 2, 'evt_2', 'running', "
                    " 'L9', 15, '2026-12-22T00:03:00Z', '2026-12-22T00:03:00Z')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_budget_reservations "
                    "(id, org_id, room_id, employee_id, source_kind, source_ref_id, period_key, "
                    " provider, model, reserved_cents, created_at, updated_at) "
                    "VALUES ('bres_bad', 'org_existing', 'room_existing', 'emp_existing', 'agent_turn', 'aturn_bad', "
                    " '2026-12', 'openai', 'gpt-5', -1, '2026-12-22T00:03:00Z', '2026-12-22T00:03:00Z')"
                )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[135])
        finally:
            db.close()

    def test_0136_agent_os_profiles_memory_and_missions(self) -> None:
        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in MIGRATIONS[:135] if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in MIGRATIONS[:135] if int(m.name[:4]) > 10])

            apply(db, [MIGRATIONS[135]])

            db.execute(
                "INSERT INTO agent_operating_profiles "
                "(employee_id, org_id, domain, role_title, charter_md, skills_json, autonomy_mode, "
                " ambient_threshold, priority, allowed_tools_json, max_steps_per_turn, wake_channel, "
                " updated_by, updated_at) "
                "VALUES ('emp_existing', 'org_existing', 'research', 'Lead Researcher', "
                " 'Verify all citations.', '[\"research\",\"fact-check\"]', 'proactive_ambient', "
                " 75, 80, '[\"room_say\",\"web_search\"]', 20, 'cloud_autopilot', "
                " 'usr_existing', '2026-12-23T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO room_autopilot_configs "
                "(org_id, room_id, autopilot_mode, max_idle_chatter_turns, max_mission_hops, "
                " max_review_rounds, max_wakes_per_min, updated_by, updated_at) "
                "VALUES ('org_existing', 'room_existing', 'guided', 3, 24, 3, 30, "
                " 'usr_existing', '2026-12-23T00:00:00Z')"
            )
            db.execute(
                "INSERT INTO agent_memories "
                "(id, org_id, employee_id, room_id, kind, title, content_md, source_seq, confidence, "
                " status, created_at, updated_at) "
                "VALUES ('amem_1', 'org_existing', 'emp_existing', 'room_existing', 'procedural', "
                " 'Quy chuẩn kiểm định Tiếng Việt', 'Luôn chạy pnpm format và kiểm tra 日本語 báo cáo', "
                " 12, 0.9, 'active', '2026-12-23T00:01:00Z', '2026-12-23T00:01:00Z')"
            )
            # Verify FTS5 trigram trigger indexed EN + VI + JA text
            fts_vi = db.execute(
                "SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH '\"Tiếng Việt\"'"
            ).fetchall()
            fts_ja = db.execute(
                "SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH '\"日本語\"'"
            ).fetchall()
            self.assertEqual(len(fts_vi), 1)
            self.assertEqual(len(fts_ja), 1)
            # Archiving removes from FTS5 index via AU trigger
            db.execute("UPDATE agent_memories SET status = 'archived' WHERE id = 'amem_1'")
            self.assertEqual(
                db.execute(
                    "SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH '\"日本語\"'"
                ).fetchall(),
                [],
            )
            # Reactivating re-indexes
            db.execute("UPDATE agent_memories SET status = 'active' WHERE id = 'amem_1'")
            self.assertEqual(len(db.execute("SELECT rowid FROM agent_memories_fts").fetchall()), 1)

            db.execute(
                "INSERT INTO agent_working_state "
                "(org_id, room_id, employee_id, task_id, scratchpad_md, checklist_json, updated_at) "
                "VALUES ('org_existing', 'room_existing', 'emp_existing', 'task_existing', "
                " 'Checking step 2', '[\"step1\"]', '2026-12-23T00:02:00Z')"
            )
            db.execute(
                "INSERT INTO mission_runs "
                "(id, org_id, room_id, title, goal_md, lead_employee_id, autopilot_mode, status, "
                " budget_cap_cents, spent_cents, hops_used, created_by, created_at, updated_at) "
                "VALUES ('mis_1', 'org_existing', 'room_existing', 'Launch Research', 'Analyze Q4', "
                " 'emp_existing', 'guided', 'running', 500, 12.5, 2, 'usr_existing', "
                " '2026-12-23T00:03:00Z', '2026-12-23T00:03:00Z')"
            )
            db.execute(
                "INSERT INTO v14_ambient_eval_log "
                "(org_id, room_id, employee_id, message_seq, score, threshold, decision, reason, "
                " model, latency_ms, created_at) "
                "VALUES ('org_existing', 'room_existing', 'emp_existing', 7, 88, 75, 'wake', "
                " 'Matches research charter', 'Qwen3-32B', 142, '2026-12-23T00:04:00Z')"
            )

            # Reject invalid CHECK constraints
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO agent_operating_profiles "
                    "(employee_id, org_id, autonomy_mode, updated_by, updated_at) "
                    "VALUES ('emp_existing', 'org_existing', 'rogue_mode', 'usr_existing', '2026-12-23T00:00:00Z')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO agent_memories "
                    "(id, org_id, employee_id, kind, title, content_md, confidence, created_at, updated_at) "
                    "VALUES ('amem_bad', 'org_existing', 'emp_existing', 'episodic', 'Bad', 'Body', 1.5, "
                    " '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO mission_runs "
                    "(id, org_id, room_id, title, goal_md, status, created_by, created_at, updated_at) "
                    "VALUES ('mis_bad', 'org_existing', 'room_existing', 'Bad', 'Goal', 'bogus', "
                    " 'usr_existing', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')"
                )

            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(schema_fingerprint(db), preflight.expected_fingerprints(MIGRATIONS)[136])
        finally:
            db.close()

    def test_0137_delivery_outbox_and_v14_composite_isolation(self) -> None:
        """V14 rows must not cross an org/room/employee boundary, including delivery state."""
        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) > 10])
            for column in ("delivery_status", "delivery_attempts", "delivery_lease_until_ms", "delivery_next_attempt_at_ms"):
                self.assertIsNotNone(
                    db.execute("SELECT 1 FROM pragma_table_info('v14_ambient_eval_log') WHERE name = ?", (column,)).fetchone()
                )
            self.assertIsNotNone(
                db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'v14_ambient_delivery_due_idx'"
                ).fetchone()
            )

            # The existing employee belongs to org_existing/room_existing. Every V14
            # write below must reject a mismatched composite tenant boundary.
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_agent_turn_runs "
                    "(id,org_id,room_id,employee_id,trigger_seq,trigger_event_id,status,autopilot_mode,max_steps,created_at,updated_at) "
                    "VALUES ('aturn_cross','org_other','room_existing','emp_existing',1,'evt_cross','running','L2',10,'now','now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_ambient_eval_log "
                    "(org_id,room_id,employee_id,message_seq,score,threshold,decision,reason,model,latency_ms,created_at) "
                    "VALUES ('org_other','room_existing','emp_existing',1,90,70,'wake','cross','model',1,'now')"
                )
            db.execute(
                "INSERT INTO v14_ambient_eval_log "
                "(org_id,room_id,employee_id,message_seq,score,threshold,decision,reason,model,latency_ms,created_at) "
                "VALUES ('org_existing','room_existing','emp_existing',1,90,70,'wake','ok','model',1,'now')"
            )
            self.assertEqual(
                db.execute(
                    "SELECT delivery_status,delivery_attempts,delivery_lease_until_ms,delivery_next_attempt_at_ms "
                    "FROM v14_ambient_eval_log WHERE message_seq=1"
                ).fetchone(),
                ("pending", 0, 0, 0),
            )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
        finally:
            db.close()

    def test_0142_ambient_lead_claims_are_unique_and_preserve_legacy_logs(self) -> None:
        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in MIGRATIONS if 10 < int(m.name[:4]) < 142])

            # Historical evaluation evidence is kept as-is; the new claim table has no backfill.
            db.execute(
                "INSERT INTO v14_ambient_eval_log "
                "(org_id,room_id,employee_id,message_seq,score,threshold,decision,reason,model,latency_ms,created_at) "
                "VALUES ('org_existing','room_existing','emp_existing',77,91,75,'wake','legacy','model',1,'now')"
            )
            apply(db, [m for m in MIGRATIONS if m.name.startswith("0142")])
            self.assertEqual(
                db.execute(
                    "SELECT decision,reason FROM v14_ambient_eval_log WHERE message_seq=77"
                ).fetchone(),
                ("wake", "legacy"),
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM v14_ambient_lead_claims WHERE message_seq=77"
                ).fetchone()[0],
                0,
            )

            db.execute(
                "INSERT INTO v14_ambient_lead_claims "
                "(org_id,room_id,message_seq,event_id,decision,lead_employee_id,score,threshold,reason,model,latency_ms,created_at) "
                "VALUES ('org_existing','room_existing',78,'evt_78','wake','emp_existing',91,75,'lead','model',1,'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_ambient_lead_claims "
                    "(org_id,room_id,message_seq,event_id,decision,lead_employee_id,score,threshold,reason,model,latency_ms,created_at) "
                    "VALUES ('org_existing','room_existing',78,'evt_other','wake','emp_existing',99,75,'second','model',1,'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_ambient_lead_claims "
                    "(org_id,room_id,message_seq,event_id,decision,lead_employee_id,score,threshold,reason,model,latency_ms,created_at) "
                    "VALUES ('org_other','room_existing',79,'evt_cross','wake','emp_existing',91,75,'cross','model',1,'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO v14_ambient_lead_claims "
                    "(org_id,room_id,message_seq,event_id,decision,lead_employee_id,score,threshold,reason,model,latency_ms,created_at) "
                    "VALUES ('org_existing','room_existing',80,'evt_bad','wake',NULL,91,75,'bad','model',1,'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
        finally:
            db.close()

    def test_0138_connector_delivery_claims_are_idempotent_and_tenant_scoped(self) -> None:
        db = sqlite3.connect(":memory:", isolation_level=None)
        try:
            db.execute("PRAGMA foreign_keys = ON")
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) > 10])
            apply(db, [m for m in MIGRATIONS if m.name.startswith("0138")])

            db.execute(
                "INSERT INTO w5_tool_connectors "
                "(id, org_id, room_id, provider, mode, target_ref, secret_enc, secret_hint, "
                " config_json, status, created_by, created_at, updated_at) "
                "VALUES ('tc_claim_1', 'org_existing', 'room_existing', 'webhook', 'webhook_only', "
                " 'https://hooks.example.test/1', 'enc:v1:mock', '****', '{}', 'active', "
                " 'usr_existing', 'now', 'now')"
            )
            db.execute(
                "INSERT INTO w5_tool_sync_delivery_claims "
                "(org_id, connector_id, direction, external_delivery_id, state, owner_token, lease_until_ms, updated_at) "
                "VALUES ('org_existing', 'tc_claim_1', 'outbound', 'delivery_1', 'processing', 'owner_1', 1000, 'now')"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w5_tool_sync_delivery_claims "
                    "(org_id, connector_id, direction, external_delivery_id, state, owner_token, lease_until_ms, updated_at) "
                    "VALUES ('org_existing', 'tc_claim_1', 'outbound', 'delivery_1', 'processing', 'owner_2', 2000, 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w5_tool_sync_delivery_claims "
                    "(org_id, connector_id, direction, external_delivery_id, state, owner_token, lease_until_ms, updated_at) "
                    "VALUES ('org_other', 'tc_claim_1', 'outbound', 'delivery_cross', 'processing', 'owner_3', 2000, 'now')"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO w5_tool_sync_delivery_claims "
                    "(org_id, connector_id, direction, external_delivery_id, state, owner_token, lease_until_ms, updated_at) "
                    "VALUES ('org_existing', 'tc_claim_1', 'outbound', 'delivery_bad', 'retryable', 'owner_4', 2000, 'now')"
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        finally:
            db.close()


class Migration0145TenantScopeTests(unittest.TestCase):
    def test_0145_additive_guards_preserve_rows_and_reject_cross_tenant_writes(self):
        with database() as db:
            apply(db, [m for m in MIGRATIONS if int(m.name[:4]) <= 10])
            populate_0010(db)
            prior = [m for m in MIGRATIONS if 10 < int(m.name[:4]) < 145]
            apply(db, prior)

            db.execute(
                "INSERT INTO organizations (id,name,status,created_by_user_id,created_at,updated_at) "
                "VALUES ('org_other','Other organization','active','usr_existing','now','now')"
            )
            db.execute(
                "INSERT INTO rooms (id,org_id,name,status,created_at) "
                "VALUES ('room_other','org_other','Other room','active','now')"
            )
            db.execute(
                "INSERT INTO employees (id,org_id,display_name,status,created_at,updated_at) "
                "VALUES ('emp_other','org_other','Other employee','active','now','now')"
            )
            db.execute(
                "INSERT INTO agent_operating_profiles (employee_id,org_id,updated_by,updated_at) "
                "VALUES ('emp_existing','org_existing','usr_existing','now')"
            )
            db.execute(
                "INSERT INTO room_autopilot_configs (org_id,room_id,updated_by,updated_at) "
                "VALUES ('org_existing','room_existing','usr_existing','now')"
            )
            db.execute(
                "INSERT INTO agent_memories "
                "(id,org_id,employee_id,room_id,title,content_md,created_at,updated_at) "
                "VALUES ('amem_0145','org_existing','emp_existing','room_existing','Tenant memory','Keep it','now','now')"
            )
            db.execute(
                "INSERT INTO agent_working_state (org_id,room_id,employee_id,updated_at) "
                "VALUES ('org_existing','room_existing','emp_existing','now')"
            )
            db.execute(
                "INSERT INTO mission_runs "
                "(id,org_id,room_id,title,goal_md,lead_employee_id,created_by,created_at,updated_at) "
                "VALUES ('mis_0145','org_existing','room_existing','Goal','Keep scope','emp_existing','usr_existing','now','now')"
            )
            db.execute(
                "INSERT INTO v14_ambient_eval_log "
                "(org_id,room_id,employee_id,message_seq,score,threshold,decision,created_at) "
                "VALUES ('org_existing','room_existing','emp_existing',145,90,75,'wake','now')"
            )

            migration = [m for m in MIGRATIONS if m.name.startswith('0145_')]
            self.assertEqual(len(migration), 1)
            before = {
                table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in (
                    'agent_operating_profiles','room_autopilot_configs','agent_memories',
                    'agent_working_state','mission_runs','v14_ambient_eval_log',
                )
            }
            apply(db, migration)
            self.assertEqual(
                {
                    table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                    for table in before
                },
                before,
            )
            self.assertEqual(
                len(db.execute(
                    "SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH 'Tenant memory'"
                ).fetchall()),
                1,
            )

            cross_tenant_writes = (
                "INSERT INTO agent_operating_profiles (employee_id,org_id,updated_by,updated_at) "
                "VALUES ('emp_existing','org_other','usr_existing','now')",
                "INSERT INTO room_autopilot_configs (org_id,room_id,updated_by,updated_at) "
                "VALUES ('org_other','room_existing','usr_existing','now')",
                "INSERT INTO agent_memories (id,org_id,employee_id,title,content_md,created_at,updated_at) "
                "VALUES ('amem_cross','org_other','emp_existing','Cross','Bad','now','now')",
                "INSERT INTO agent_working_state (org_id,room_id,employee_id,updated_at) "
                "VALUES ('org_other','room_other','emp_existing','now')",
                "INSERT INTO mission_runs (id,org_id,room_id,title,goal_md,created_by,created_at,updated_at) "
                "VALUES ('mis_cross','org_other','room_existing','Cross','Bad','usr_existing','now','now')",
                "INSERT INTO v14_ambient_eval_log "
                "(org_id,room_id,employee_id,message_seq,score,threshold,decision,created_at) "
                "VALUES ('org_other','room_existing','emp_existing',146,90,75,'wake','now')",
            )
            for statement in cross_tenant_writes:
                with self.assertRaisesRegex(sqlite3.IntegrityError, 'TENANT_SCOPE'):
                    db.execute(statement)
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'TENANT_SCOPE'):
                db.execute("UPDATE agent_memories SET room_id='room_other' WHERE id='amem_0145'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'TENANT_SCOPE_PARENT'):
                db.execute("UPDATE employees SET org_id='org_other' WHERE id='emp_existing'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'TENANT_SCOPE_PARENT'):
                db.execute("UPDATE rooms SET org_id='org_other' WHERE id='room_existing'")
            for index in (
                'rooms_org_id_id_uq','employees_org_id_id_uq',
                'idx_v11_email_in_chan_status','idx_v11_email_out_chan_status',
            ):
                self.assertIsNotNone(
                    db.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", (index,)).fetchone()
                )
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [('ok',)])


class W7MonetaryMigrationTests(unittest.TestCase):
    def test_0144_separates_money_from_quota_and_preserves_legacy_rows(self):
        with database() as db:
            prior = [m for m in MIGRATIONS if int(m.name[:4]) <= 143]
            migration = [m for m in MIGRATIONS if int(m.name[:4]) == 144]
            self.assertEqual(len(migration), 1)
            apply(db, [m for m in prior if int(m.name[:4]) <= 10])
            populate_0010(db)
            apply(db, [m for m in prior if int(m.name[:4]) > 10])

            db.execute("""INSERT INTO v14_budget_reservations
                (id, org_id, room_id, employee_id, source_kind, source_ref_id, period_key,
                 provider, model, reserved_cents, created_at, updated_at)
                VALUES ('legacy_res_1', 'org_existing', 'room_existing', 'emp_existing',
                        'agent_turn', 'step_legacy', '2026-12', 'provider', 'model', 125,
                        'before', 'before')""")

            db.execute("""INSERT INTO task_cost_ledger
                (id, org_id, room_id, task_id, employee_id, provider, model,
                 estimated_cents, actual_cents, input_tokens, output_tokens, created_at)
                VALUES ('legacy_task_cost', 'org_existing', 'room_existing', NULL, 'emp_existing',
                        'provider', 'model', 20, 25, 10, 5, 'before')""")

            def add_usage(event_id, timestamp, amount):
                payload = ('{"agent_messages":' + str(amount)
                    + ',"tasks_completed":0,"runner_minutes":0,"storage_bytes":0,'
                    + '"packs_installed":0,"integrations_active":0}')
                db.execute("""INSERT INTO w7_usage_events
                    (event_id, org_id, period_ym, created_at, payload_json, live_snapshot_json,
                     quota_snapshot_json, rate_snapshot_json, overage_enabled)
                    VALUES (?, 'org_existing', '2026-12', ?, ?, '{}', '{}', '{}', 0)""",
                    (event_id, timestamp, payload))

            add_usage('usage_before_0144', 'before', 1)
            apply(db, migration)
            self.assertEqual(db.execute(
                "SELECT event_kind, status FROM w7_usage_events WHERE event_id = 'usage_before_0144'"
            ).fetchone(), ('usage', 'metered'))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM w7_usage_events").fetchone(), (1,))
            self.assertEqual(db.execute(
                "SELECT id, reserved_cents, status FROM v14_budget_reservations"
            ).fetchone(), ('legacy_res_1', 125, 'reserved'))
            self.assertEqual(db.execute(
                "SELECT id, reserved_cents FROM w7_budget_reservations_compat WHERE source_ref_id = 'step_legacy'"
            ).fetchone(), ('legacy_res_1', 125))
            self.assertEqual(db.execute(
                "SELECT id, idempotency_key FROM w7_task_cost_ledger_compat WHERE id = 'legacy_task_cost'"
            ).fetchone(), ('legacy_task_cost', None))

            db.execute("""INSERT INTO task_cost_ledger
                (id, org_id, room_id, task_id, employee_id, provider, model,
                 estimated_cents, actual_cents, input_tokens, output_tokens, created_at, idempotency_key)
                VALUES ('shadow_task_cost', 'org_existing', 'room_existing', NULL, 'emp_existing',
                        'provider', 'model', 80, 88, 100, 50, 'now', 'w2_charge_1')""")
            db.execute("""INSERT INTO w7_usage_events
                (event_id, org_id, period_ym, created_at, payload_json, live_snapshot_json,
                 quota_snapshot_json, rate_snapshot_json, overage_enabled, event_kind, currency,
                 source_kind, source_ref_id, money_status, room_id, employee_id, task_id,
                 provider, model, estimated_cents, reserved_cents, requested_cents,
                 accepted_cents, overage_cents, prompt_tokens, completion_tokens,
                 pricing_unknown, money_updated_at)
                VALUES ('money_task_cost', 'org_existing', '2026-12', 'now', '{}', '{}', '{}', '{}', 0,
                        'monetary', 'USD', 'task_cost', 'w2_charge_1', 'settled', 'room_existing',
                        'emp_existing', NULL, 'provider', 'model', 12, 0, 12, 12, 0, 10, 5, 0, 'now')""")
            self.assertEqual(db.execute(
                "SELECT id, actual_cents, idempotency_key FROM w7_task_cost_ledger_compat "
                "WHERE org_id = 'org_existing' AND idempotency_key = 'w2_charge_1'"
            ).fetchall(), [('money_task_cost', 12, 'w2_charge_1')])
            self.assertEqual(db.execute(
                "SELECT idempotency_key FROM task_cost_ledger WHERE id = 'legacy_task_cost'"
            ).fetchone(), (None,))

            add_usage('usage_after_0144', 'after', 2)
            self.assertEqual(db.execute(
                "SELECT agent_messages FROM w7_usage_meters WHERE org_id = 'org_existing' AND period_ym = '2026-12'"
            ).fetchone(), (3,))

            money_sql = """INSERT INTO w7_usage_events
                (event_id, org_id, period_ym, created_at, payload_json, live_snapshot_json,
                 quota_snapshot_json, rate_snapshot_json, overage_enabled, event_kind, currency,
                 source_kind, source_ref_id, money_status, room_id, employee_id, task_id,
                 provider, model, estimated_cents, reserved_cents, pricing_unknown, money_updated_at)
                VALUES (?, 'org_existing', '2026-12', 'money-now', '{}', '{}', '{}', '{}', 0,
                        'monetary', ?, 'agent_turn', ?, 'reserved', 'room_existing',
                        'emp_existing', ?, 'provider', 'model', 100, 100, 0, 'money-now')"""
            db.execute(money_sql, ('money_1', 'USD', 'step_legacy', TASK_ID))
            self.assertEqual(db.execute(
                "SELECT agent_messages FROM w7_usage_meters WHERE org_id = 'org_existing' AND period_ym = '2026-12'"
            ).fetchone(), (3,))
            self.assertEqual(db.execute(
                "SELECT id, reserved_cents FROM w7_budget_reservations_compat WHERE source_ref_id = 'step_legacy'"
            ).fetchone(), ('money_1', 100))
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(money_sql, ('money_duplicate', 'USD', 'step_legacy', TASK_ID))
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'W7_MONEY_EVENT_INVALID'):
                db.execute(money_sql, ('money_no_currency', None, 'step_2', TASK_ID))

            with self.assertRaisesRegex(sqlite3.IntegrityError, 'W7_MONEY_SETTLEMENT_INVALID'):
                db.execute("UPDATE w7_usage_events SET money_status = 'settled' WHERE event_id = 'money_1'")
            db.execute("""UPDATE w7_usage_events SET money_status = 'settlement_review_required', requested_cents = 150,
                accepted_cents = 100, overage_cents = 50, prompt_tokens = 10, completion_tokens = 5
                WHERE event_id = 'money_1'""")
            self.assertEqual(db.execute(
                "SELECT status, settled_cents FROM w7_budget_reservations_compat WHERE source_ref_id = 'step_legacy'"
            ).fetchone(), ('settled', 100))
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'W7_MONEY_TERMINAL_STATE'):
                db.execute("UPDATE w7_usage_events SET money_status = 'refunded' WHERE event_id = 'money_1'")
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


if __name__ == "__main__":
    unittest.main()
