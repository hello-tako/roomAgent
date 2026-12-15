import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  exportSqliteWithoutFts,
  restoreSqliteWithFtsRebuild,
  sanitizeD1SqlDump,
  verifyBackupBundle,
} from "./backup-d1-fts5.mjs";

const BACKUP_SCRIPT = fileURLToPath(new URL("./backup-d1-fts5.mjs", import.meta.url));

function createSampleDb(dbPath, { externalContent = false } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE organizations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE billing_plans (
        code TEXT PRIMARY KEY,
        monthly_cents INTEGER NOT NULL,
        max_rooms INTEGER NOT NULL
      );
      CREATE TABLE rooms (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES organizations(id),
        name TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES organizations(id),
        room_id TEXT NOT NULL REFERENCES rooms(id),
        title TEXT NOT NULL,
        state TEXT NOT NULL
      );
      CREATE TABLE room_notes (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES organizations(id),
        room_id TEXT NOT NULL REFERENCES rooms(id),
        body TEXT NOT NULL,
        superseded_by TEXT
      );
    `);

    if (externalContent) {
      db.exec(`
        CREATE VIRTUAL TABLE room_notes_fts USING fts5(
          body,
          content='room_notes',
          content_rowid='rowid',
          tokenize='trigram'
        );
        CREATE TRIGGER room_notes_ai AFTER INSERT ON room_notes BEGIN
          INSERT INTO room_notes_fts(rowid, body) VALUES (new.rowid, new.body);
        END;
        CREATE TRIGGER room_notes_ad AFTER DELETE ON room_notes BEGIN
          INSERT INTO room_notes_fts(room_notes_fts, rowid, body) VALUES('delete', old.rowid, old.body);
        END;
        CREATE TRIGGER room_notes_au AFTER UPDATE ON room_notes BEGIN
          INSERT INTO room_notes_fts(room_notes_fts, rowid, body) VALUES('delete', old.rowid, old.body);
          INSERT INTO room_notes_fts(rowid, body) VALUES (new.rowid, new.body);
        END;
      `);
    } else {
      db.exec(`
        CREATE VIRTUAL TABLE room_notes_fts USING fts5(body, tokenize='trigram');
        CREATE TRIGGER room_notes_insert AFTER INSERT ON room_notes WHEN NEW.superseded_by IS NULL BEGIN
          INSERT INTO room_notes_fts(rowid, body) VALUES (NEW.rowid, NEW.body);
        END;
        CREATE TRIGGER room_notes_update AFTER UPDATE OF body, superseded_by ON room_notes BEGIN
          DELETE FROM room_notes_fts WHERE rowid = OLD.rowid;
          INSERT INTO room_notes_fts(rowid, body) SELECT NEW.rowid, NEW.body WHERE NEW.superseded_by IS NULL;
        END;
        CREATE TRIGGER room_notes_remove AFTER DELETE ON room_notes BEGIN
          DELETE FROM room_notes_fts WHERE rowid = OLD.rowid;
        END;
      `);
    }

    db.exec(`
      INSERT INTO billing_plans(code, monthly_cents, max_rooms) VALUES
        ('free', 0, 5),
        ('team', 4900, 200);
      INSERT INTO organizations(id, name, status) VALUES
        ('org_01', 'Kumiro Engineering', 'active');
      INSERT INTO rooms(id, org_id, name, status) VALUES
        ('room_01', 'org_01', 'Incident Response', 'active'),
        ('room_02', 'org_01', 'Release Ops', 'active');
      INSERT INTO tasks(id, org_id, room_id, title, state) VALUES
        ('task_01', 'org_01', 'room_01', 'Verify D1 Time Travel', 'in_progress'),
        ('task_02', 'org_01', 'room_02', 'Load test 200 rooms', 'done');
      INSERT INTO room_notes(id, org_id, room_id, body, superseded_by) VALUES
        ('note_01', 'org_01', 'room_01', 'Temporary note to create rowid gap', NULL),
        ('note_02', 'org_01', 'room_01', 'D1 rollback checklist: capture Time Travel bookmark before migration 0055.', NULL),
        ('note_03', 'org_01', 'room_02', 'Kiểm tra sao lưu FTS5 tiếng Việt with ''quoted''\nmulti-line payload.', NULL);
      DELETE FROM room_notes WHERE id = 'note_01';
    `);
  } finally {
    db.close();
  }
}

test("exports standalone trigram FTS5 DB without shadow tables and restores with working FTS5 queries", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-standalone-"));
  try {
    const srcDb = join(workDir, "source.sqlite");
    const backupDir = join(workDir, "backup");
    const restoredDb = join(workDir, "restored.sqlite");

    createSampleDb(srcDb, { externalContent: false });

    const bundle1 = exportSqliteWithoutFts(srcDb, {
      outDir: backupDir,
      bookmarkHint: "bm_w1_0001",
    });
    const bundle2 = exportSqliteWithoutFts(srcDb, { engine: "python" });

    assert.equal(bundle1.sha256, bundle2.sha256);
    assert.equal(bundle1.sql, bundle2.sql);

    assert.deepEqual(bundle1.tables, [
      "billing_plans",
      "organizations",
      "room_notes",
      "rooms",
      "tasks",
    ]);
    assert.deepEqual(bundle1.fts_tables, ["room_notes_fts"]);
    assert.deepEqual(bundle1.excluded_shadow_tables, [
      "room_notes_fts_config",
      "room_notes_fts_content",
      "room_notes_fts_data",
      "room_notes_fts_docsize",
      "room_notes_fts_idx",
    ]);
    assert.deepEqual(bundle1.row_counts, {
      billing_plans: 2,
      organizations: 1,
      room_notes: 2,
      rooms: 2,
      tasks: 2,
    });

    for (const shadowName of bundle1.excluded_shadow_tables) {
      assert.equal(
        bundle1.sql.includes(shadowName),
        false,
        `dump.sql must not reference shadow table ${shadowName}`,
      );
    }
    assert.match(
      bundle1.sql,
      /INSERT INTO "room_notes_fts"\("room_notes_fts"\) VALUES\('rebuild'\);/,
    );

    const verified = verifyBackupBundle(backupDir);
    assert.equal(verified.ok, true);
    assert.equal(verified.sha256, bundle1.sha256);

    const restored = restoreSqliteWithFtsRebuild(backupDir, restoredDb);
    assert.equal(restored.ok, true);
    assert.equal(restored.sha256, bundle1.sha256);
    assert.deepEqual(restored.row_counts, bundle1.row_counts);
    assert.deepEqual(restored.fts_tables, ["room_notes_fts"]);

    const srcConn = new DatabaseSync(srcDb, { readOnly: true });
    const dstConn = new DatabaseSync(restoredDb);
    try {
      const srcHits = srcConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'rollback'")
        .all();
      const dstHits = dstConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'rollback'")
        .all();
      assert.deepEqual(dstHits, srcHits);
      assert.deepEqual(
        dstHits.map((r) => Number(r.rowid)),
        [2],
      );

      const viHits = dstConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'sao lưu'")
        .all();
      assert.deepEqual(
        viHits.map((r) => Number(r.rowid)),
        [3],
      );

      // Ensure restored triggers continue synchronizing room_notes -> room_notes_fts
      dstConn.exec(`
        INSERT INTO room_notes(id, org_id, room_id, body, superseded_by)
        VALUES ('note_04', 'org_01', 'room_02', 'Post-restore trigram search verification', NULL);
      `);
      const postInsertHits = dstConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'trigram'")
        .all();
      assert.equal(postInsertHits.length, 1);
    } finally {
      srcConn.close();
      dstConn.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("exports and rebuilds external-content FTS5 tables without storing duplicate FTS rows", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-external-"));
  try {
    const srcDb = join(workDir, "ext-source.sqlite");
    const restoredDb = join(workDir, "ext-restored.sqlite");

    createSampleDb(srcDb, { externalContent: true });
    const bundle = exportSqliteWithoutFts(srcDb);

    assert.equal(bundle.sql.includes('INSERT INTO "room_notes_fts"("rowid"'), false);
    assert.match(
      bundle.sql,
      /INSERT INTO "room_notes_fts"\("room_notes_fts"\) VALUES\('rebuild'\);/,
    );

    const restored = restoreSqliteWithFtsRebuild(bundle, restoredDb, { engine: "python" });
    assert.equal(restored.ok, true);

    const dstConn = new DatabaseSync(restoredDb, { readOnly: true });
    try {
      const hits = dstConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'Time Travel'")
        .all();
      assert.deepEqual(
        hits.map((r) => Number(r.rowid)),
        [2],
      );
    } finally {
      dstConn.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("rejects tampered backup dump on SHA-256 check and enforces overwrite flag", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-tamper-"));
  try {
    const srcDb = join(workDir, "src.sqlite");
    const backupDir = join(workDir, "backup");
    const targetDb = join(workDir, "target.sqlite");

    createSampleDb(srcDb);
    exportSqliteWithoutFts(srcDb, { outDir: backupDir });

    const originalSql = readFileSync(join(backupDir, "dump.sql"), "utf8");
    writeFileSync(join(backupDir, "dump.sql"), `${originalSql}\n-- tampered\n`, "utf8");

    assert.throws(() => verifyBackupBundle(backupDir), /SHA-256 mismatch/);
    assert.throws(() => restoreSqliteWithFtsRebuild(backupDir, targetDb), /SHA-256 mismatch/);

    writeFileSync(join(backupDir, "dump.sql"), originalSql, "utf8");
    restoreSqliteWithFtsRebuild(backupDir, targetDb);
    assert.throws(() => restoreSqliteWithFtsRebuild(backupDir, targetDb), /already exists/);

    const overwritten = restoreSqliteWithFtsRebuild(backupDir, targetDb, { overwrite: true });
    assert.equal(overwritten.ok, true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("CLI export/verify/restore/sanitize roundtrip handles raw D1 SQL dumps with FTS5 shadow tables", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-cli-"));
  try {
    const srcDb = join(workDir, "cli-src.sqlite");
    const outDir = join(workDir, "cli-backup");
    const dstDb = join(workDir, "cli-dst.sqlite");
    const rawDumpPath = join(workDir, "raw-d1.sql");
    const cleanDumpPath = join(workDir, "clean-d1.sql");

    createSampleDb(srcDb);

    const exportOut = JSON.parse(
      execFileSync(
        process.execPath,
        [BACKUP_SCRIPT, "export", "--db", srcDb, "--out-dir", outDir, "--bookmark", "bm_cli_1"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(exportOut.ok, true);

    const verifyOut = JSON.parse(
      execFileSync(process.execPath, [BACKUP_SCRIPT, "verify", "--in", outDir], {
        encoding: "utf8",
      }),
    );
    assert.equal(verifyOut.ok, true);
    assert.equal(verifyOut.sha256, exportOut.sha256);

    const restoreOut = JSON.parse(
      execFileSync(
        process.execPath,
        [BACKUP_SCRIPT, "restore", "--in", outDir, "--target-db", dstDb],
        { encoding: "utf8" },
      ),
    );
    assert.equal(restoreOut.ok, true);
    assert.deepEqual(restoreOut.row_counts, exportOut.row_counts);

    const syntheticRawDump = [
      "PRAGMA foreign_keys = OFF;",
      "BEGIN TRANSACTION;",
      "CREATE TABLE room_notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);",
      "INSERT INTO room_notes VALUES ('n1', 'Incident runbook rollback test');",
      "CREATE VIRTUAL TABLE room_notes_fts USING fts5(body, content='room_notes', content_rowid='rowid', tokenize='trigram');",
      "CREATE TABLE room_notes_fts_data(id INTEGER PRIMARY KEY, block BLOB);",
      "INSERT INTO room_notes_fts_data VALUES(1, X'0102');",
      "CREATE TABLE room_notes_fts_idx(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;",
      "CREATE TABLE room_notes_fts_docsize(id INTEGER PRIMARY KEY, sz BLOB);",
      "CREATE TABLE room_notes_fts_config(k PRIMARY KEY, v) WITHOUT ROWID;",
      "INSERT INTO room_notes_fts_config VALUES('version', 4);",
      "COMMIT;",
    ].join("\n");
    writeFileSync(rawDumpPath, syntheticRawDump, "utf8");

    const sanitizeOut = JSON.parse(
      execFileSync(
        process.execPath,
        [BACKUP_SCRIPT, "sanitize", "--in", rawDumpPath, "--out", cleanDumpPath],
        { encoding: "utf8" },
      ),
    );
    assert.equal(sanitizeOut.ok, true);
    assert.equal(sanitizeOut.stripped_statements, 6);

    const sanitizedSql = readFileSync(cleanDumpPath, "utf8");
    const pureSanitized = sanitizeD1SqlDump(syntheticRawDump);
    assert.equal(sanitizedSql, pureSanitized.sql);
    assert.equal(sanitizedSql.includes("room_notes_fts_data"), false);
    assert.match(
      sanitizedSql,
      /INSERT INTO "room_notes_fts"\("room_notes_fts"\) VALUES\('rebuild'\);/,
    );

    const sanitizedDb = join(workDir, "sanitized.sqlite");
    const restoredSanitized = restoreSqliteWithFtsRebuild(cleanDumpPath, sanitizedDb);
    assert.equal(restoredSanitized.ok, true);
    const conn = new DatabaseSync(sanitizedDb, { readOnly: true });
    try {
      const hits = conn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'rollback'")
        .all();
      assert.deepEqual(
        hits.map((r) => Number(r.rowid)),
        [1],
      );
    } finally {
      conn.close();
    }

    // Regression test (W1 review MED-7): standalone FTS5 table + BEGIN...END trigger blocks
    // must preserve standalone indexed rows and keep trigger bodies intact across sanitize+restore.
    const standaloneDump = [
      "PRAGMA foreign_keys = OFF;",
      "BEGIN TRANSACTION;",
      "CREATE TABLE org_audit (id TEXT PRIMARY KEY, action TEXT NOT NULL);",
      "CREATE TRIGGER immutable_audit_no_update BEFORE UPDATE ON org_audit BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_LOG'); END;",
      "CREATE VIRTUAL TABLE room_notes_fts USING fts5(body, tokenize='trigram');",
      "CREATE TABLE room_notes_fts_data(id INTEGER PRIMARY KEY, block BLOB);",
      "INSERT INTO room_notes_fts_data VALUES(1, X'0102');",
      "CREATE TABLE room_notes_fts_idx(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;",
      "CREATE TABLE room_notes_fts_content(id INTEGER PRIMARY KEY, c0);",
      "INSERT INTO room_notes_fts_content VALUES(7, 'Standalone FTS5 note survives backup sanitize');",
      "CREATE TABLE room_notes_fts_docsize(id INTEGER PRIMARY KEY, sz BLOB);",
      "CREATE TABLE room_notes_fts_config(k PRIMARY KEY, v) WITHOUT ROWID;",
      "COMMIT;",
    ].join("\n");
    const standaloneCleanPath = join(workDir, "standalone-clean.sql");
    const standaloneRes = sanitizeD1SqlDump(standaloneDump);
    writeFileSync(standaloneCleanPath, standaloneRes.sql, "utf8");
    const standaloneDb = join(workDir, "standalone.sqlite");
    const restoredStandalone = restoreSqliteWithFtsRebuild(standaloneCleanPath, standaloneDb);
    assert.equal(restoredStandalone.ok, true);
    const conn2 = new DatabaseSync(standaloneDb, { readOnly: true });
    try {
      const hits2 = conn2
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'Standalone'")
        .all();
      assert.deepEqual(
        hits2.map((r) => Number(r.rowid)),
        [7],
      );
    } finally {
      conn2.close();
    }
    const conn2Rw = new DatabaseSync(standaloneDb);
    try {
      conn2Rw.prepare("INSERT INTO org_audit VALUES ('aud1', 'login')").run();
      assert.throws(
        () => conn2Rw.prepare("UPDATE org_audit SET action = 'x' WHERE id = 'aud1'").run(),
        /IMMUTABLE_AUDIT_LOG/,
      );
    } finally {
      conn2Rw.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
