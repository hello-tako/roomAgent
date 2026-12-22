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

test("sanitizeD1SqlDump handles real sqlite iterdump single-quoted FTS5 shadow DDL, leading comments, out-of-order FK tables, and triggers without duplicate FTS rows", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-iterdump-"));
  try {
    const srcDb = join(workDir, "iterdump-src.sqlite");
    createSampleDb(srcDb, { externalContent: false });

    // 1. Real Python sqlite3 .iterdump() output (single-quoted shadow DDL, no PRAGMA foreign_keys=OFF,
    //    room_notes before rooms alphabetically, both INSERT INTO "room_notes_fts" and "room_notes_fts_content").
    const rawIterdump = execFileSync(
      "python3",
      [
        "-c",
        "import sqlite3, sys; conn = sqlite3.connect(sys.argv[1]); sys.stdout.write('\\n'.join(conn.iterdump()) + '\\n'); conn.close()",
        srcDb,
      ],
      { encoding: "utf8" },
    );
    assert.match(rawIterdump, /CREATE TABLE 'room_notes_fts_config'/);
    assert.match(rawIterdump, /CREATE TABLE 'room_notes_fts_content'/);
    assert.equal(/PRAGMA\s+foreign_keys/i.test(rawIterdump), false);

    const sanitizedIterdump = sanitizeD1SqlDump(rawIterdump);
    assert.match(sanitizedIterdump.sql, /^PRAGMA foreign_keys = OFF;/);
    assert.match(sanitizedIterdump.sql, /PRAGMA foreign_keys = ON;\s*$/);
    for (const sfx of ["_config", "_content", "_data", "_docsize", "_idx"]) {
      assert.equal(
        sanitizedIterdump.sql.includes(`room_notes_fts${sfx}`),
        false,
        `expected room_notes_fts${sfx} to be stripped`,
      );
    }

    const iterdumpCleanPath = join(workDir, "iterdump-clean.sql");
    writeFileSync(iterdumpCleanPath, sanitizedIterdump.sql, "utf8");
    const iterdumpRestoredDb = join(workDir, "iterdump-restored.sqlite");
    const restoredIter = restoreSqliteWithFtsRebuild(iterdumpCleanPath, iterdumpRestoredDb, {
      engine: "node",
    });
    assert.equal(restoredIter.ok, true);

    const iterConn = new DatabaseSync(iterdumpRestoredDb);
    try {
      const ftsCount = Number(
        iterConn.prepare("SELECT COUNT(*) AS count FROM room_notes_fts").get().count,
      );
      const notesCount = Number(
        iterConn.prepare("SELECT COUNT(*) AS count FROM room_notes").get().count,
      );
      assert.equal(notesCount, 2);
      assert.equal(ftsCount, 2, "must not double-insert standalone FTS5 rows");

      const hits = iterConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'rollback'")
        .all();
      assert.equal(hits.length, 1);

      // Post-restore trigger sync check (insert + delete)
      iterConn.exec(
        "INSERT INTO room_notes(id, org_id, room_id, body, superseded_by) VALUES ('note_post', 'org_01', 'room_01', 'UniquePostRestoreToken', NULL);",
      );
      assert.equal(
        iterConn
          .prepare(
            "SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'UniquePostRestoreToken'",
          )
          .all().length,
        1,
      );
    } finally {
      iterConn.close();
    }

    // 2. wrangler d1 export-style dump: leading -- and /* */ comments, child FK tables before parent tables,
    //    early CREATE TRIGGER before data INSERTs, single-quoted shadow DDL, and both direct + _content inserts.
    const commentedOutOfOrderDump = [
      "-- D1 export header comment",
      "/* Block comment before transaction */",
      "BEGIN TRANSACTION;",
      "-- Child table appears BEFORE parent tables rooms & organizations!",
      "CREATE TABLE room_notes (",
      "  id TEXT PRIMARY KEY,",
      "  org_id TEXT NOT NULL REFERENCES organizations(id),",
      "  room_id TEXT NOT NULL REFERENCES rooms(id),",
      "  body TEXT NOT NULL,",
      "  superseded_by TEXT",
      ");",
      "/* Standalone FTS5 virtual table with leading block comment */",
      "CREATE VIRTUAL TABLE 'room_notes_fts' USING fts5(body, tokenize='trigram');",
      "-- Trigger declared BEFORE bulk data INSERTs",
      "CREATE TRIGGER room_notes_insert AFTER INSERT ON room_notes WHEN NEW.superseded_by IS NULL BEGIN",
      "  INSERT INTO room_notes_fts(rowid, body) VALUES (NEW.rowid, NEW.body);",
      "END;",
      "INSERT INTO room_notes VALUES ('n_a', 'org_1', 'room_1', 'Alpha runbook verification', NULL);",
      "INSERT INTO room_notes VALUES ('n_b', 'org_1', 'room_1', 'Bravo incident mitigation', NULL);",
      "-- Direct FTS inserts plus single-quoted shadow tables with leading comments",
      "INSERT INTO 'room_notes_fts' VALUES ('Alpha runbook verification');",
      "INSERT INTO 'room_notes_fts' VALUES ('Bravo incident mitigation');",
      "-- Shadow config",
      "CREATE TABLE 'room_notes_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;",
      "INSERT INTO 'room_notes_fts_config' VALUES('version', 4);",
      "/* Shadow content */",
      "CREATE TABLE 'room_notes_fts_content'(id INTEGER PRIMARY KEY, c0);",
      "INSERT INTO 'room_notes_fts_content' VALUES(1, 'Alpha runbook verification');",
      "INSERT INTO 'room_notes_fts_content' VALUES(2, 'Bravo incident mitigation');",
      "-- Shadow data, docsize, idx",
      "CREATE TABLE 'room_notes_fts_data'(id INTEGER PRIMARY KEY, block BLOB);",
      "INSERT INTO 'room_notes_fts_data' VALUES(1, X'0102');",
      "CREATE TABLE 'room_notes_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);",
      "INSERT INTO 'room_notes_fts_docsize' VALUES(1, X'05');",
      "CREATE TABLE 'room_notes_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;",
      "INSERT INTO 'room_notes_fts_idx' VALUES(1, X'', 2);",
      "-- Parent tables appear AFTER child table room_notes",
      "CREATE TABLE rooms (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id));",
      "INSERT INTO rooms VALUES ('room_1', 'org_1');",
      "CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL);",
      "INSERT INTO organizations VALUES ('org_1', 'Kumiro Test Org');",
      "COMMIT;",
    ].join("\n");

    const sanitizedCommented = sanitizeD1SqlDump(commentedOutOfOrderDump);
    assert.match(sanitizedCommented.sql, /^PRAGMA foreign_keys = OFF;/);
    assert.match(sanitizedCommented.sql, /PRAGMA foreign_keys = ON;\s*$/);
    assert.match(
      sanitizedCommented.sql,
      /INSERT INTO "room_notes_fts"\("room_notes_fts"\) VALUES\('rebuild'\);/,
    );
    for (const sfx of ["_config", "_content", "_data", "_docsize", "_idx"]) {
      assert.equal(sanitizedCommented.sql.includes(`room_notes_fts${sfx}`), false);
    }

    const commentedCleanPath = join(workDir, "commented-clean.sql");
    writeFileSync(commentedCleanPath, sanitizedCommented.sql, "utf8");
    const commentedRestoredDb = join(workDir, "commented-restored.sqlite");
    const restoredCommented = restoreSqliteWithFtsRebuild(commentedCleanPath, commentedRestoredDb, {
      engine: "node",
    });
    assert.equal(restoredCommented.ok, true);

    const commentedConn = new DatabaseSync(commentedRestoredDb, { readOnly: true });
    try {
      const ftsTotal = Number(
        commentedConn.prepare("SELECT COUNT(*) AS count FROM room_notes_fts").get().count,
      );
      assert.equal(
        ftsTotal,
        2,
        "must contain exactly 2 FTS rows without trigger/content duplicates",
      );
      const alphaHits = commentedConn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'Alpha'")
        .all();
      assert.equal(alphaHits.length, 1);
    } finally {
      commentedConn.close();
    }

    // 3. _content-only dump (no direct INSERT INTO room_notes_fts) with early CREATE TRIGGER
    const contentOnlyWithTriggerDump = commentedOutOfOrderDump
      .split("\n")
      .filter((line) => !line.startsWith("INSERT INTO 'room_notes_fts' VALUES"))
      .join("\n");
    const sanitizedContentOnly = sanitizeD1SqlDump(contentOnlyWithTriggerDump);
    const contentOnlyDb = join(workDir, "content-only-restored.sqlite");
    const contentOnlySqlPath = join(workDir, "content-only-clean.sql");
    writeFileSync(contentOnlySqlPath, sanitizedContentOnly.sql, "utf8");
    const restoredContentOnly = restoreSqliteWithFtsRebuild(contentOnlySqlPath, contentOnlyDb, {
      engine: "node",
    });
    assert.equal(restoredContentOnly.ok, true);
    const contentOnlyConn = new DatabaseSync(contentOnlyDb, { readOnly: true });
    try {
      const ftsCount = Number(
        contentOnlyConn.prepare("SELECT COUNT(*) AS count FROM room_notes_fts").get().count,
      );
      assert.equal(ftsCount, 2, "rewritten _content + deferred trigger must not double-insert");
    } finally {
      contentOnlyConn.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("standalone .sql file ignores unrelated sibling manifest.json while dump.sql still validates sibling manifest.json", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-manifest-scope-"));
  try {
    const cleanExportPath = join(workDir, "clean-export.sql");
    const targetDb = join(workDir, "restored.sqlite");
    const cleanSql = [
      "PRAGMA foreign_keys = OFF;",
      "BEGIN TRANSACTION;",
      "CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL);",
      "INSERT INTO rooms VALUES ('r1', 'Ops Room');",
      "COMMIT;",
      "PRAGMA foreign_keys = ON;",
    ].join("\n");
    writeFileSync(cleanExportPath, cleanSql, "utf8");

    // Unrelated manifest.json in the same directory with mismatched sha256 and row_counts
    writeFileSync(
      join(workDir, "manifest.json"),
      JSON.stringify({
        format: 1,
        sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        tables: ["unrelated_table"],
        row_counts: { rooms: 999 },
      }),
      "utf8",
    );

    const verified = verifyBackupBundle(cleanExportPath);
    assert.equal(verified.ok, true);

    const restored = restoreSqliteWithFtsRebuild(cleanExportPath, targetDb, { engine: "node" });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.row_counts, { rooms: 1 });

    // A file explicitly named dump.sql MUST still validate its sibling manifest.json
    const dumpSqlPath = join(workDir, "dump.sql");
    writeFileSync(dumpSqlPath, cleanSql, "utf8");
    assert.throws(() => verifyBackupBundle(dumpSqlPath), /SHA-256 mismatch/);
    assert.throws(
      () => restoreSqliteWithFtsRebuild(dumpSqlPath, join(workDir, "restored2.sqlite")),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("sanitizeD1SqlDump extracts CREATE VIRTUAL TABLE from Python 3.12 / sqlite3 .dump writable_schema sqlite_master and sqlite_schema rows", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-writable-schema-"));
  try {
    const py312Dump = [
      "BEGIN TRANSACTION;",
      "CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL);",
      "INSERT INTO \"organizations\" VALUES('org_01','Acme');",
      "CREATE TABLE rooms (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL);",
      "INSERT INTO \"rooms\" VALUES('room_01','org_01','Core');",
      "CREATE TABLE room_notes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), room_id TEXT NOT NULL REFERENCES rooms(id), body TEXT NOT NULL, superseded_by TEXT);",
      "INSERT INTO \"room_notes\" VALUES('n1','org_01','room_01','Rollback drill complete',NULL);",
      "INSERT INTO \"room_notes\" VALUES('n2','org_01','room_01','Canary verification healthy',NULL);",
      "PRAGMA writable_schema=ON;",
      "INSERT INTO sqlite_master(type,name,tbl_name,rootpage,sql)VALUES('table','room_notes_fts','room_notes_fts',0,'CREATE VIRTUAL TABLE room_notes_fts USING fts5(body, tokenize=''trigram'')');",
      "CREATE TABLE 'room_notes_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;",
      "INSERT INTO \"room_notes_fts_config\" VALUES('version',4);",
      "CREATE TABLE 'room_notes_fts_content'(id INTEGER PRIMARY KEY, c0);",
      "INSERT INTO \"room_notes_fts_content\" VALUES(1,'Rollback drill complete');",
      "INSERT INTO \"room_notes_fts_content\" VALUES(2,'Canary verification healthy');",
      "CREATE TABLE 'room_notes_fts_data'(id INTEGER PRIMARY KEY, block BLOB);",
      "CREATE TABLE 'room_notes_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);",
      "CREATE TABLE 'room_notes_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;",
      "CREATE TRIGGER room_notes_ai AFTER INSERT ON room_notes WHEN NEW.superseded_by IS NULL BEGIN INSERT INTO room_notes_fts(rowid, body) VALUES (NEW.rowid, NEW.body); END;",
      "PRAGMA writable_schema=OFF;",
      "COMMIT;",
    ].join("\n");

    const sanitized = sanitizeD1SqlDump(py312Dump);
    assert.equal(/writable_schema/i.test(sanitized.sql), false);
    assert.equal(/sqlite_master/i.test(sanitized.sql), false);
    assert.match(sanitized.sql, /CREATE VIRTUAL TABLE room_notes_fts USING fts5/i);

    const cleanPath = join(workDir, "py312-clean.sql");
    writeFileSync(cleanPath, sanitized.sql, "utf8");
    const restoredDb = join(workDir, "py312-restored.sqlite");
    const restored = restoreSqliteWithFtsRebuild(cleanPath, restoredDb, { engine: "node" });
    assert.equal(restored.ok, true);

    const conn = new DatabaseSync(restoredDb);
    try {
      const ftsCount = Number(
        conn.prepare("SELECT COUNT(*) AS count FROM room_notes_fts").get().count,
      );
      assert.equal(ftsCount, 2);
      const hits = conn
        .prepare("SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH 'Rollback'")
        .all();
      assert.equal(hits.length, 1);
    } finally {
      conn.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("sanitizeD1SqlDump strips room_message_search_index (0133) shadow tables with and without virtual table DDL and rebuilds trigram index", () => {
  const workDir = mkdtempSync(join(tmpdir(), "d1-fts5-room-msg-search-"));
  try {
    // 1. Full dump matching migration 0133 (standalone FTS5 table without _fts suffix)
    const fullDump = [
      "BEGIN TRANSACTION;",
      "CREATE TABLE room_message_reactions (org_id TEXT NOT NULL, room_id TEXT NOT NULL, seq INTEGER NOT NULL, actor_id TEXT NOT NULL, emoji TEXT NOT NULL, created_at TEXT NOT NULL);",
      "INSERT INTO room_message_reactions VALUES ('org_1', 'room_1', 1, 'usr_1', '👍', '2026-12-17T00:00:00.000Z');",
      "CREATE VIRTUAL TABLE IF NOT EXISTS room_message_search_index USING fts5(room_id UNINDEXED, org_id UNINDEXED, seq UNINDEXED, body, tokenize = 'trigram');",
      "CREATE TABLE 'room_message_search_index_config'(k PRIMARY KEY, v) WITHOUT ROWID;",
      "INSERT INTO 'room_message_search_index_config' VALUES('version', 4);",
      "CREATE TABLE 'room_message_search_index_content'(id INTEGER PRIMARY KEY, c0, c1, c2, c3);",
      "INSERT INTO 'room_message_search_index_content' VALUES(10, 'room_1', 'org_1', 1, 'Triển khai bản phát hành multilingual search');",
      "INSERT INTO 'room_message_search_index_content' VALUES(11, 'room_1', 'org_1', 2, 'リリース手順の確認が完了しました');",
      "CREATE TABLE 'room_message_search_index_data'(id INTEGER PRIMARY KEY, block BLOB);",
      "INSERT INTO 'room_message_search_index_data' VALUES(1, X'0102');",
      "CREATE TABLE 'room_message_search_index_docsize'(id INTEGER PRIMARY KEY, sz BLOB);",
      "CREATE TABLE 'room_message_search_index_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;",
      "COMMIT;",
    ].join("\n");

    const sanitizedFull = sanitizeD1SqlDump(fullDump);
    for (const sfx of ["_config", "_content", "_data", "_docsize", "_idx"]) {
      assert.equal(
        sanitizedFull.sql.includes(`room_message_search_index${sfx}`),
        false,
        `expected room_message_search_index${sfx} to be stripped`,
      );
    }
    assert.match(
      sanitizedFull.sql,
      /INSERT INTO "room_message_search_index"\("room_message_search_index"\) VALUES\('rebuild'\);/,
    );

    const cleanPath = join(workDir, "room-msg-clean.sql");
    writeFileSync(cleanPath, sanitizedFull.sql, "utf8");
    const restoredDb = join(workDir, "room-msg-restored.sqlite");
    const restored = restoreSqliteWithFtsRebuild(cleanPath, restoredDb, { engine: "node" });
    assert.equal(restored.ok, true);

    const conn = new DatabaseSync(restoredDb, { readOnly: true });
    try {
      const viHits = conn
        .prepare(
          "SELECT rowid, seq FROM room_message_search_index WHERE room_message_search_index MATCH 'phát hành'",
        )
        .all();
      assert.equal(viHits.length, 1);
      assert.equal(Number(viHits[0].rowid), 10);

      const jaHits = conn
        .prepare(
          "SELECT rowid, seq FROM room_message_search_index WHERE room_message_search_index MATCH 'リリース手順'",
        )
        .all();
      assert.equal(jaHits.length, 1);
      assert.equal(Number(jaHits[0].rowid), 11);
    } finally {
      conn.close();
    }

    // 2. Partial/orphan dump lacking CREATE VIRTUAL TABLE exercises the fallback regex
    const orphanDump = [
      "BEGIN TRANSACTION;",
      "INSERT INTO room_message_reactions VALUES ('org_1', 'room_1', 2, 'usr_1', '🚀', '2026-12-17T00:01:00.000Z');",
      "CREATE TABLE room_message_search_index_data(id INTEGER PRIMARY KEY, block BLOB);",
      "INSERT INTO room_message_search_index_data VALUES(1, X'01');",
      "INSERT INTO room_message_search_index_idx VALUES(1, X'', 2);",
      "INSERT INTO room_message_search_index_content VALUES(1, 'room_1', 'org_1', 1, 'hello');",
      "INSERT INTO room_message_search_index_docsize VALUES(1, X'05');",
      "INSERT INTO room_message_search_index_config VALUES('version', 4);",
      "CREATE TRIGGER trg_shadow_guard BEFORE DELETE ON room_message_search_index_data BEGIN SELECT 1; END;",
      "COMMIT;",
    ].join("\n");

    const sanitizedOrphan = sanitizeD1SqlDump(orphanDump);
    assert.equal(sanitizedOrphan.stripped_statements, 7);
    assert.equal(sanitizedOrphan.sql.includes("room_message_search_index_"), false);
    assert.equal(sanitizedOrphan.sql.includes("room_message_reactions"), true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("0136 agent_memories_fts trigram standalone index survives sanitize and restore (EN/VI/JA)", () => {
  const workDir = mkdtempSync(join(tmpdir(), "kumiro-agent-mem-fts-"));
  try {
    const dump = [
      "PRAGMA foreign_keys = OFF;",
      "BEGIN TRANSACTION;",
      "CREATE TABLE agent_memories (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, employee_id TEXT NOT NULL, title TEXT NOT NULL, content_md TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');",
      "INSERT INTO agent_memories VALUES ('amem_1', 'org_1', 'emp_1', 'Quy chuẩn phát hành', 'Luôn chạy pnpm format và kiểm tra リリース手順 trước khi gửi PR.', 'active');",
      "CREATE VIRTUAL TABLE agent_memories_fts USING fts5(title, content_md, tokenize='trigram');",
      "CREATE TABLE agent_memories_fts_data(id INTEGER PRIMARY KEY, block BLOB);",
      "INSERT INTO agent_memories_fts_data VALUES(1, X'0102');",
      "CREATE TABLE agent_memories_fts_idx(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;",
      "CREATE TABLE agent_memories_fts_content(id INTEGER PRIMARY KEY, c0, c1);",
      "INSERT INTO agent_memories_fts_content VALUES(1, 'Quy chuẩn phát hành', 'Luôn chạy pnpm format và kiểm tra リリース手順 trước khi gửi PR.');",
      "CREATE TABLE agent_memories_fts_docsize(id INTEGER PRIMARY KEY, sz BLOB);",
      "CREATE TABLE agent_memories_fts_config(k PRIMARY KEY, v) WITHOUT ROWID;",
      "COMMIT;",
    ].join("\n");
    const sanitized = sanitizeD1SqlDump(dump);
    for (const sfx of ["_config", "_content", "_data", "_docsize", "_idx"]) {
      assert.equal(sanitized.sql.includes(`agent_memories_fts${sfx}`), false);
    }
    const cleanPath = join(workDir, "agent-mem-clean.sql");
    writeFileSync(cleanPath, sanitized.sql, "utf8");
    const restoredDb = join(workDir, "agent-mem-restored.sqlite");
    const restored = restoreSqliteWithFtsRebuild(cleanPath, restoredDb, { engine: "node" });
    assert.equal(restored.ok, true);
    const conn = new DatabaseSync(restoredDb, { readOnly: true });
    try {
      const viHits = conn
        .prepare(
          "SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH '\"phát hành\"'",
        )
        .all();
      assert.equal(viHits.length, 1);
      const jaHits = conn
        .prepare(
          "SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH '\"リリース手順\"'",
        )
        .all();
      assert.equal(jaHits.length, 1);
    } finally {
      conn.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
