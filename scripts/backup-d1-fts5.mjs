#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const FTS5_SHADOW_SUFFIXES = ["_config", "_content", "_data", "_docsize", "_idx"];
const INTERNAL_PREFIXES = ["sqlite_", "_cf_"];

let NodeDatabaseSync = null;
try {
  const sqliteMod = await import("node:sqlite");
  if (typeof sqliteMod?.DatabaseSync === "function") {
    NodeDatabaseSync = sqliteMod.DatabaseSync;
  }
} catch {
  NodeDatabaseSync = null;
}

const PYTHON_SQLITE_DRIVER = String.raw`
import base64
import json
import sqlite3
import sys

def encode_val(v):
    if v is None:
        return None
    if isinstance(v, (bytes, bytearray, memoryview)):
        return {"__blob_b64__": base64.b64encode(bytes(v)).decode("ascii")}
    return v

req = json.loads(sys.stdin.read())
mode = req["mode"]
db_path = req["dbPath"]
conn = sqlite3.connect(db_path)
conn.row_factory = sqlite3.Row
try:
    if mode == "exec":
        conn.executescript(req["sql"])
        out = {"ok": True}
    elif mode == "query":
        cur = conn.execute(req["sql"], req.get("params") or [])
        cols = [d[0] for d in cur.description] if cur.description else []
        rows = [{c: encode_val(row[i]) for i, c in enumerate(cols)} for row in cur.fetchall()]
        out = {"rows": rows}
    elif mode == "inspect":
        master = [
            dict(r)
            for r in conn.execute(
                "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
            ).fetchall()
        ]
        table_meta = {}
        for row in master:
            if row["type"] == "table" and row["name"] and not row["name"].startswith(("sqlite_", "_cf_")):
                qname = '"' + row["name"].replace('"', '""') + '"'
                try:
                    xinfo = [dict(r) for r in conn.execute(f"PRAGMA table_xinfo({qname})").fetchall()]
                except Exception:
                    xinfo = [dict(r) for r in conn.execute(f"PRAGMA table_info({qname})").fetchall()]
                table_meta[row["name"]] = xinfo
        out = {"master": master, "tableMeta": table_meta}
    elif mode == "export_rows":
        table_data = {}
        for item in req["queries"]:
            cur = conn.execute(item["sql"])
            cols = [d[0] for d in cur.description] if cur.description else []
            table_data[item["name"]] = [
                {c: encode_val(row[i]) for i, c in enumerate(cols)} for row in cur.fetchall()
            ]
        out = {"tableData": table_data}
    else:
        raise ValueError(f"Unsupported mode: {mode}")
    sys.stdout.write(json.dumps(out))
finally:
    conn.close()
`;

function decodePythonRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v && typeof v === "object" && typeof v.__blob_b64__ === "string") {
      out[k] = Buffer.from(v.__blob_b64__, "base64");
    } else {
      out[k] = v;
    }
  }
  return out;
}

function runPythonDriver(payload) {
  const raw = execFileSync("python3", ["-c", PYTHON_SQLITE_DRIVER], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return JSON.parse(raw);
}

function resolveEngine(requested = "auto") {
  if (requested === "python") return "python";
  if (requested === "node") {
    if (!NodeDatabaseSync) {
      throw new Error("node:sqlite DatabaseSync is unavailable in this Node runtime");
    }
    return "node";
  }
  return NodeDatabaseSync ? "node" : "python";
}

function openEngineAdapter(dbPath, engineName, readonly = false) {
  const engine = resolveEngine(engineName);
  if (engine === "node") {
    const db = new NodeDatabaseSync(dbPath, readonly ? { readOnly: true } : {});
    return {
      engine: "node",
      exec(sql) {
        db.exec(sql);
      },
      query(sql, params = []) {
        return db.prepare(sql).all(...params);
      },
      inspect() {
        const master = db
          .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
          .all();
        const tableMeta = {};
        for (const row of master) {
          if (row.type === "table" && row.name && !isInternalName(row.name)) {
            const qname = quoteIdent(row.name);
            try {
              tableMeta[row.name] = db.prepare(`PRAGMA table_xinfo(${qname})`).all();
            } catch {
              tableMeta[row.name] = db.prepare(`PRAGMA table_info(${qname})`).all();
            }
          }
        }
        return { master, tableMeta };
      },
      exportRows(queries) {
        const tableData = {};
        for (const item of queries) {
          tableData[item.name] = db.prepare(item.sql).all();
        }
        return tableData;
      },
      close() {
        db.close();
      },
    };
  }

  return {
    engine: "python",
    exec(sql) {
      runPythonDriver({ mode: "exec", dbPath, sql });
    },
    query(sql, params = []) {
      const res = runPythonDriver({ mode: "query", dbPath, sql, params });
      return res.rows.map(decodePythonRow);
    },
    inspect() {
      return runPythonDriver({ mode: "inspect", dbPath });
    },
    exportRows(queries) {
      const res = runPythonDriver({ mode: "export_rows", dbPath, queries });
      const tableData = {};
      for (const [name, rows] of Object.entries(res.tableData)) {
        tableData[name] = rows.map(decodePythonRow);
      }
      return tableData;
    },
    close() {},
  };
}

export function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function isInternalName(name) {
  return INTERNAL_PREFIXES.some((prefix) => String(name ?? "").startsWith(prefix));
}

function isFts5CreateSql(sql) {
  return /^CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(stripLeadingSqlComments(sql));
}

function hasFts5ContentOption(sql) {
  return /\bcontent\s*=/i.test(String(sql ?? ""));
}

function isContentlessFts5(sql) {
  return /\bcontent\s*=\s*(?:''|"")/i.test(String(sql ?? ""));
}

function formatSqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `X'${Buffer.from(value).toString("hex")}'`;
  }
  const text = String(value);
  if (text.includes("\0")) {
    return `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
  }
  return `'${text.replaceAll("'", "''")}'`;
}

function ensureSemicolon(sql) {
  const trimmed = String(sql).trim();
  return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
}

function buildTableExportPlan(tableName, createSql, columnsMeta) {
  const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(String(createSql ?? ""));
  const storedCols = columnsMeta.filter((col) => Number(col.hidden ?? 0) === 0);
  const colNames = storedCols.map((col) => col.name);
  const lowerNames = new Set(colNames.map((n) => n.toLowerCase()));
  const pkCols = storedCols
    .filter((col) => Number(col.pk ?? 0) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk));

  const hasIntegerPkAlias =
    !withoutRowid && pkCols.length === 1 && /^INTEGER$/i.test(String(pkCols[0].type ?? "").trim());
  const hasReservedRowidCol =
    lowerNames.has("rowid") || lowerNames.has("_rowid_") || lowerNames.has("oid");
  const includeRowid = !withoutRowid && !hasIntegerPkAlias && !hasReservedRowidCol;

  const selectCols = [
    ...(includeRowid ? [`rowid AS "__export_rowid__"`] : []),
    ...colNames.map(quoteIdent),
  ];
  const orderBy = !withoutRowid
    ? "rowid ASC"
    : pkCols.length > 0
      ? pkCols.map((c) => `${quoteIdent(c.name)} ASC`).join(", ")
      : colNames.map((c) => `${quoteIdent(c)} ASC`).join(", ");

  const insertCols = [...(includeRowid ? [quoteIdent("rowid")] : []), ...colNames.map(quoteIdent)];

  return {
    tableName,
    includeRowid,
    colNames,
    insertColsSql: insertCols.join(", "),
    selectSql: `SELECT ${selectCols.join(", ")} FROM ${quoteIdent(tableName)}${orderBy ? ` ORDER BY ${orderBy}` : ""}`,
  };
}

export function exportSqliteWithoutFts(dbPath, options = {}) {
  const resolvedDbPath = resolve(dbPath);
  if (!existsSync(resolvedDbPath)) {
    throw new Error(`Source database does not exist: ${resolvedDbPath}`);
  }

  const adapter = openEngineAdapter(resolvedDbPath, options.engine ?? "auto", true);
  try {
    const { master, tableMeta } = adapter.inspect();

    const ftsTables = [];
    const ftsSqlMap = new Map();
    for (const row of master) {
      if (row.type === "table" && !isInternalName(row.name) && isFts5CreateSql(row.sql)) {
        ftsTables.push(row.name);
        ftsSqlMap.set(row.name, row.sql);
      }
    }
    ftsTables.sort();

    const shadowTableNames = new Set();
    for (const ftsName of ftsTables) {
      for (const suffix of FTS5_SHADOW_SUFFIXES) {
        shadowTableNames.add(`${ftsName}${suffix}`);
      }
    }

    const excludedShadowTables = [];
    const regularTables = [];
    const regularTableSqlMap = new Map();
    const indexes = [];
    const views = [];
    const triggers = [];

    for (const row of master) {
      if (!row.name || isInternalName(row.name) || isInternalName(row.tbl_name)) continue;

      if (row.type === "table") {
        if (shadowTableNames.has(row.name)) {
          excludedShadowTables.push(row.name);
          continue;
        }
        if (ftsSqlMap.has(row.name)) {
          continue;
        }
        regularTables.push(row.name);
        regularTableSqlMap.set(row.name, row.sql);
      } else if (row.type === "index") {
        if (row.sql && !shadowTableNames.has(row.tbl_name)) {
          indexes.push(row);
        }
      } else if (row.type === "view") {
        if (row.sql) views.push(row);
      } else if (row.type === "trigger") {
        if (row.sql && !shadowTableNames.has(row.tbl_name)) {
          triggers.push(row);
        }
      }
    }

    regularTables.sort();
    excludedShadowTables.sort();
    indexes.sort((a, b) => a.name.localeCompare(b.name));
    views.sort((a, b) => a.name.localeCompare(b.name));
    triggers.sort((a, b) => a.name.localeCompare(b.name));

    const queries = [];
    const tablePlans = new Map();
    for (const tbl of regularTables) {
      const plan = buildTableExportPlan(tbl, regularTableSqlMap.get(tbl), tableMeta[tbl] ?? []);
      tablePlans.set(tbl, plan);
      queries.push({ name: tbl, sql: plan.selectSql });
    }

    const standaloneFtsMeta = new Map();
    for (const ftsName of ftsTables) {
      const createSql = ftsSqlMap.get(ftsName);
      if (!hasFts5ContentOption(createSql)) {
        const cols = (tableMeta[ftsName] ?? [])
          .filter((c) => Number(c.hidden ?? 0) === 0 && c.name !== ftsName && c.name !== "rank")
          .map((c) => c.name);
        standaloneFtsMeta.set(ftsName, cols);
        if (cols.length > 0) {
          const colSelect = [`rowid AS "__export_rowid__"`, ...cols.map(quoteIdent)].join(", ");
          queries.push({
            name: `__fts__:${ftsName}`,
            sql: `SELECT ${colSelect} FROM ${quoteIdent(ftsName)} ORDER BY rowid ASC`,
          });
        }
      }
    }

    const exportedData = adapter.exportRows(queries);
    const rowCounts = {};
    const lines = [
      "-- FTS5-safe D1/SQLite backup dump",
      "-- FTS5 shadow tables (*_data, *_idx, *_content, *_docsize, *_config) excluded",
      "PRAGMA foreign_keys = OFF;",
      "BEGIN TRANSACTION;",
    ];

    for (const tbl of regularTables) {
      lines.push(ensureSemicolon(regularTableSqlMap.get(tbl)));
      const plan = tablePlans.get(tbl);
      const rows = exportedData[tbl] ?? [];
      rowCounts[tbl] = rows.length;
      for (const row of rows) {
        const values = [];
        if (plan.includeRowid) {
          values.push(formatSqlLiteral(row.__export_rowid__));
        }
        for (const colName of plan.colNames) {
          values.push(formatSqlLiteral(row[colName]));
        }
        lines.push(
          `INSERT INTO ${quoteIdent(tbl)}(${plan.insertColsSql}) VALUES (${values.join(", ")});`,
        );
      }
    }

    for (const idx of indexes) {
      lines.push(ensureSemicolon(idx.sql));
    }
    for (const view of views) {
      lines.push(ensureSemicolon(view.sql));
    }

    for (const ftsName of ftsTables) {
      const createSql = ftsSqlMap.get(ftsName);
      lines.push(ensureSemicolon(createSql));
      if (standaloneFtsMeta.has(ftsName)) {
        const cols = standaloneFtsMeta.get(ftsName);
        const ftsRows = exportedData[`__fts__:${ftsName}`] ?? [];
        const insertColsSql = [quoteIdent("rowid"), ...cols.map(quoteIdent)].join(", ");
        for (const row of ftsRows) {
          const vals = [
            formatSqlLiteral(row.__export_rowid__),
            ...cols.map((c) => formatSqlLiteral(row[c])),
          ];
          lines.push(
            `INSERT INTO ${quoteIdent(ftsName)}(${insertColsSql}) VALUES (${vals.join(", ")});`,
          );
        }
      }
      if (!isContentlessFts5(createSql)) {
        lines.push(`INSERT INTO ${quoteIdent(ftsName)}(${quoteIdent(ftsName)}) VALUES('rebuild');`);
      }
    }

    for (const trig of triggers) {
      lines.push(ensureSemicolon(trig.sql));
    }

    lines.push("COMMIT;");
    lines.push("PRAGMA foreign_keys = ON;");

    const sql = `${lines.join("\n")}\n`;
    const sha256 = sha256Hex(sql);
    const manifest = {
      format: 1,
      backup_at: options.backupAt ?? new Date().toISOString(),
      bookmark_hint: options.bookmarkHint ?? null,
      tables: regularTables,
      fts_tables: ftsTables,
      excluded_shadow_tables: excludedShadowTables,
      row_counts: rowCounts,
      sha256,
    };

    if (options.outDir) {
      const outDir = resolve(options.outDir);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "dump.sql"), sql, "utf8");
      writeFileSync(
        join(outDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
      );
    }

    return {
      sql,
      sha256,
      tables: regularTables,
      fts_tables: ftsTables,
      excluded_shadow_tables: excludedShadowTables,
      row_counts: rowCounts,
      manifest,
    };
  } finally {
    adapter.close();
  }
}

function loadDumpBundle(dumpSource) {
  if (dumpSource && typeof dumpSource === "object" && typeof dumpSource.sql === "string") {
    const manifest = dumpSource.manifest ?? null;
    const expectedSha256 = dumpSource.sha256 ?? manifest?.sha256 ?? null;
    return {
      sql: dumpSource.sql,
      expectedSha256,
      manifest,
      tables: dumpSource.tables ?? manifest?.tables ?? null,
      ftsTables: dumpSource.fts_tables ?? manifest?.fts_tables ?? [],
      expectedRowCounts: dumpSource.row_counts ?? manifest?.row_counts ?? null,
    };
  }

  if (typeof dumpSource === "string") {
    const resolved = resolve(dumpSource);
    if (!existsSync(resolved)) {
      throw new Error(`Backup source does not exist: ${resolved}`);
    }
    const stat = statSync(resolved);
    const sqlPath = stat.isDirectory() ? join(resolved, "dump.sql") : resolved;
    const manifestPath = stat.isDirectory()
      ? join(resolved, "manifest.json")
      : basename(resolved) === "dump.sql"
        ? join(dirname(resolved), "manifest.json")
        : null;
    if (!existsSync(sqlPath)) {
      throw new Error(`Missing dump SQL file: ${sqlPath}`);
    }
    const sql = readFileSync(sqlPath, "utf8");
    const manifest =
      manifestPath && existsSync(manifestPath)
        ? JSON.parse(readFileSync(manifestPath, "utf8"))
        : null;
    return {
      sql,
      expectedSha256: manifest?.sha256 ?? null,
      manifest,
      tables: manifest?.tables ?? null,
      ftsTables: manifest?.fts_tables ?? [],
      expectedRowCounts: manifest?.row_counts ?? null,
    };
  }

  throw new Error("Invalid dumpBundle or directory path");
}

export function verifyBackupBundle(dumpSource) {
  const bundle = loadDumpBundle(dumpSource);
  const actualSha256 = sha256Hex(bundle.sql);
  if (bundle.expectedSha256 && actualSha256 !== bundle.expectedSha256) {
    throw new Error(
      `Backup SHA-256 mismatch: expected ${bundle.expectedSha256}, computed ${actualSha256}`,
    );
  }
  return {
    ok: true,
    sha256: actualSha256,
    tables: bundle.tables ?? [],
    fts_tables: bundle.ftsTables ?? [],
    row_counts: bundle.expectedRowCounts ?? {},
  };
}

export function restoreSqliteWithFtsRebuild(dumpSource, targetDbPath, options = {}) {
  const bundle = loadDumpBundle(dumpSource);
  const actualSha256 = sha256Hex(bundle.sql);
  if (bundle.expectedSha256 && actualSha256 !== bundle.expectedSha256) {
    throw new Error(
      `Backup SHA-256 mismatch: expected ${bundle.expectedSha256}, computed ${actualSha256}`,
    );
  }

  const resolvedTarget = resolve(targetDbPath);
  if (existsSync(resolvedTarget)) {
    if (!options.overwrite) {
      throw new Error(
        `Target database already exists: ${resolvedTarget} (pass overwrite: true or --overwrite)`,
      );
    }
    rmSync(resolvedTarget, { force: true });
    rmSync(`${resolvedTarget}-wal`, { force: true });
    rmSync(`${resolvedTarget}-shm`, { force: true });
  }
  mkdirSync(dirname(resolvedTarget), { recursive: true });

  const adapter = openEngineAdapter(resolvedTarget, options.engine ?? "auto", false);
  try {
    adapter.exec(bundle.sql);

    const integrityRows = adapter.query("PRAGMA integrity_check;");
    const integrityOk =
      integrityRows.length === 1 && String(integrityRows[0]?.integrity_check) === "ok";
    if (!integrityOk) {
      throw new Error(`SQLite integrity_check failed: ${JSON.stringify(integrityRows)}`);
    }

    if (!options.skipForeignKeyCheck) {
      const fkRows = adapter.query("PRAGMA foreign_key_check;");
      if (fkRows.length > 0) {
        throw new Error(`SQLite foreign_key_check failed: ${JSON.stringify(fkRows)}`);
      }
    }

    const { master } = adapter.inspect();
    const restoredFtsTables = master
      .filter(
        (row) => row.type === "table" && !isInternalName(row.name) && isFts5CreateSql(row.sql),
      )
      .map((row) => row.name)
      .sort();

    for (const ftsName of restoredFtsTables) {
      const createSql = master.find((r) => r.name === ftsName)?.sql ?? "";
      if (!isContentlessFts5(createSql)) {
        adapter.exec(
          `INSERT INTO ${quoteIdent(ftsName)}(${quoteIdent(ftsName)}) VALUES('integrity-check');`,
        );
      }
    }

    const restoredRowCounts = {};
    const expectedRowCounts = bundle.expectedRowCounts ?? {};
    const tablesToCheck =
      bundle.tables ??
      master
        .filter(
          (row) =>
            row.type === "table" &&
            !isInternalName(row.name) &&
            !isFts5CreateSql(row.sql) &&
            !restoredFtsTables.some((fts) =>
              FTS5_SHADOW_SUFFIXES.some((sfx) => row.name === `${fts}${sfx}`),
            ),
        )
        .map((row) => row.name)
        .sort();

    for (const tbl of tablesToCheck) {
      const row = adapter.query(`SELECT COUNT(*) AS count FROM ${quoteIdent(tbl)};`)[0];
      const count = Number(row?.count ?? 0);
      restoredRowCounts[tbl] = count;
      if (Object.hasOwn(expectedRowCounts, tbl) && expectedRowCounts[tbl] !== count) {
        throw new Error(
          `Row count mismatch on ${tbl}: expected ${expectedRowCounts[tbl]}, restored ${count}`,
        );
      }
    }

    return {
      ok: true,
      target_db: resolvedTarget,
      sha256: actualSha256,
      tables: tablesToCheck,
      fts_tables: restoredFtsTables,
      row_counts: restoredRowCounts,
    };
  } finally {
    adapter.close();
  }
}

function stripSqlStringsAndComments(sql) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        out += " ";
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") i += 1;
      else inSingle = !inSingle;
      out += " ";
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (inDouble && next === '"') i += 1;
      else inDouble = !inDouble;
      out += " ";
      continue;
    }
    if (!inSingle && !inDouble) out += ch;
  }
  return out;
}

function isInsideTriggerBody(currentBuf) {
  const clean = stripSqlStringsAndComments(currentBuf);
  if (!/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(clean)) {
    return false;
  }
  const openers = (clean.match(/\b(?:BEGIN|CASE)\b/gi) ?? []).length;
  const closers = (clean.match(/\bEND\b/gi) ?? []).length;
  return openers > closers;
}

function splitSqlStatements(rawSql) {
  const statements = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < rawSql.length; i += 1) {
    const ch = rawSql[i];
    const next = rawSql[i + 1] ?? "";

    if (inLineComment) {
      buf += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      buf += ch;
      if (ch === "*" && next === "/") {
        buf += next;
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        buf += ch + next;
        i += 1;
        inLineComment = true;
        continue;
      }
      if (ch === "/" && next === "*") {
        buf += ch + next;
        i += 1;
        inBlockComment = true;
        continue;
      }
    }

    buf += ch;
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        buf += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      if (inDouble && next === '"') {
        buf += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
    } else if (ch === ";" && !inSingle && !inDouble && !isInsideTriggerBody(buf)) {
      const trimmed = buf.trim();
      if (trimmed) statements.push(trimmed);
      buf = "";
    }
  }
  if (buf.trim()) statements.push(buf.trim());
  return statements;
}

function stripLeadingSqlComments(sql) {
  let s = String(sql ?? "");
  while (true) {
    s = s.trimStart();
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      if (nl === -1) return "";
      s = s.slice(nl + 1);
      continue;
    }
    if (s.startsWith("/*")) {
      const end = s.indexOf("*/", 2);
      if (end === -1) return "";
      s = s.slice(end + 2);
      continue;
    }
    break;
  }
  return s;
}

function stripSqlCommentsPreservingStrings(sql) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        out += " ";
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }
    out += ch;
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        out += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      if (inDouble && next === '"') {
        out += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
    }
  }
  return out;
}

function splitTopLevelSqlCsv(input) {
  const parts = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1] ?? "";
    if (ch === "'" && !inDouble) {
      buf += ch;
      if (inSingle && next === "'") {
        buf += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      buf += ch;
      if (inDouble && next === '"') {
        buf += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "," && parenDepth === 0) {
        if (buf.trim()) parts.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function parseFts5Definition(stmt) {
  const cleanStmt = stripLeadingSqlComments(stmt);
  const match = cleanStmt.match(
    /^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?([A-Za-z0-9_]+)['"`\]]?\s+USING\s+fts5\s*\(([\s\S]+)\)\s*;?$/i,
  );
  if (!match) return null;
  const name = match[1];
  const args = splitTopLevelSqlCsv(stripSqlCommentsPreservingStrings(match[2]));
  let hasExternalContent = false;
  let isContentless = false;
  const columns = [];
  for (const arg of args) {
    if (arg.includes("=")) {
      const contentMatch = arg.match(/^content\s*=\s*(['"]?)(.*?)\1$/i);
      if (contentMatch) {
        if (contentMatch[2].trim().length > 0) {
          hasExternalContent = true;
        } else {
          isContentless = true;
        }
      }
      continue;
    }
    const colToken = arg.replace(/^['"`[]/, "").split(/['"`\s\]]/)[0];
    if (colToken && !/^(UNINDEXED)$/i.test(colToken)) {
      columns.push(colToken);
    }
  }
  return { name, columns, hasExternalContent, isContentless };
}

function isFtsControlInsert(cleanStmt, ftsNameLower) {
  const colListMatch = cleanStmt.match(
    /^INSERT(?:\s+OR\s+\w+)?\s+INTO\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?[A-Za-z0-9_]+['"`\]]?\s*\(([^)]*)\)/i,
  );
  if (!colListMatch) return false;
  const cols = colListMatch[1]
    .split(",")
    .map((c) =>
      c
        .trim()
        .replace(/^['"`[]|['"`\]]$/g, "")
        .toLowerCase(),
    )
    .filter(Boolean);
  return cols.includes(ftsNameLower);
}

function unquoteSqlStringLiteral(expr) {
  const trimmed = String(expr ?? "").trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return null;
}

function extractWritableSchemaVirtualTableSql(stmt) {
  const cleanStmt = stripLeadingSqlComments(stmt).trim();
  const match = cleanStmt.match(
    /^INSERT(?:\s+OR\s+\w+)?\s+INTO\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?sqlite_(?:master|schema)['"`\]]?(?:\s*\(([^)]*)\))?\s*VALUES\s*\(([\s\S]+)\)\s*;?$/i,
  );
  if (!match) return null;
  const values = splitTopLevelSqlCsv(match[2]);
  let typeIdx = 0;
  let sqlIdx = 4;
  if (match[1]) {
    const cols = match[1]
      .split(",")
      .map((c) =>
        c
          .trim()
          .replace(/^['"`[]|['"`\]]$/g, "")
          .toLowerCase(),
      )
      .filter(Boolean);
    typeIdx = cols.indexOf("type");
    sqlIdx = cols.indexOf("sql");
  }
  if (typeIdx < 0 || sqlIdx < 0 || values.length <= Math.max(typeIdx, sqlIdx)) {
    return null;
  }
  const entryType = unquoteSqlStringLiteral(values[typeIdx]);
  const rawCreateSql = unquoteSqlStringLiteral(values[sqlIdx]);
  if (!entryType || entryType.toLowerCase() !== "table" || !rawCreateSql) {
    return null;
  }
  if (!/^CREATE\s+VIRTUAL\s+TABLE\b/i.test(stripLeadingSqlComments(rawCreateSql))) {
    return null;
  }
  return ensureSemicolon(rawCreateSql);
}

const FALLBACK_FTS5_SHADOW_RE =
  /(?:_fts|^room_message_search_index)_(?:data|idx|content|docsize|config)$/i;

export function sanitizeD1SqlDump(rawSql) {
  const rawStatements = splitSqlStatements(rawSql);
  let strippedCount = 0;
  const statements = [];
  for (const rawStmt of rawStatements) {
    const cleanRaw = stripLeadingSqlComments(rawStmt).trim();
    if (/^PRAGMA\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?writable_schema\s*=/i.test(cleanRaw)) {
      strippedCount += 1;
      continue;
    }
    const extractedVirtualDdl = extractWritableSchemaVirtualTableSql(rawStmt);
    if (extractedVirtualDdl) {
      strippedCount += 1;
      statements.push(extractedVirtualDdl);
      continue;
    }
    statements.push(rawStmt);
  }
  const ftsMeta = new Map();
  for (const stmt of statements) {
    const parsed = parseFts5Definition(stmt);
    if (parsed && !ftsMeta.has(parsed.name.toLowerCase())) {
      ftsMeta.set(parsed.name.toLowerCase(), parsed);
    }
  }

  const shadowToFts = new Map();
  for (const meta of ftsMeta.values()) {
    for (const sfx of FTS5_SHADOW_SUFFIXES) {
      shadowToFts.set(`${meta.name}${sfx}`.toLowerCase(), { ...meta, suffix: sfx });
    }
  }

  const ftsWithDirectDataInserts = new Set();
  for (const stmt of statements) {
    const cleanStmt = stripLeadingSqlComments(stmt);
    if (!cleanStmt) continue;
    const insertMatch = cleanStmt.match(
      /^INSERT(?:\s+OR\s+\w+)?\s+INTO\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?([A-Za-z0-9_]+)['"`\]]?/i,
    );
    const targetLower = insertMatch?.[1]?.toLowerCase() ?? null;
    if (targetLower && ftsMeta.has(targetLower) && !isFtsControlInsert(cleanStmt, targetLower)) {
      ftsWithDirectDataInserts.add(targetLower);
    }
  }

  const kept = [];
  const deferredTriggers = [];
  const createdFts = new Set();
  const pendingFtsInserts = new Map();

  for (const stmt of statements) {
    const cleanStmt = stripLeadingSqlComments(stmt);
    if (!cleanStmt) continue;

    const parsedFts = parseFts5Definition(cleanStmt);
    if (parsedFts) {
      const ftsKey = parsedFts.name.toLowerCase();
      createdFts.add(ftsKey);
      kept.push(ensureSemicolon(stmt));
      if (pendingFtsInserts.has(ftsKey)) {
        kept.push(...pendingFtsInserts.get(ftsKey));
        pendingFtsInserts.delete(ftsKey);
      }
      continue;
    }

    if (/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(cleanStmt)) {
      const triggerTableMatch = cleanStmt.match(
        /\bON\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?([A-Za-z0-9_]+)['"`\]]?/i,
      );
      const triggerTable = triggerTableMatch?.[1]?.toLowerCase() ?? null;
      if (
        triggerTable &&
        (shadowToFts.has(triggerTable) || FALLBACK_FTS5_SHADOW_RE.test(triggerTable))
      ) {
        strippedCount += 1;
        continue;
      }
      deferredTriggers.push(ensureSemicolon(stmt));
      continue;
    }

    const targetMatch = cleanStmt.match(
      /^(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?([A-Za-z0-9_]+)['"`\]]?/i,
    );
    const indexTargetMatch = cleanStmt.match(
      /^CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?[A-Za-z0-9_]+['"`\]]?\s+ON\s+['"`[]?([A-Za-z0-9_]+)['"`\]]?/i,
    );
    const targetName = (targetMatch?.[1] ?? indexTargetMatch?.[1])?.toLowerCase() ?? null;
    if (targetName) {
      const meta = shadowToFts.get(targetName);
      if (
        meta &&
        meta.suffix === "_content" &&
        !meta.hasExternalContent &&
        !meta.isContentless &&
        meta.columns.length > 0 &&
        /^INSERT(?:\s+OR\s+\w+)?\s+INTO\b/i.test(cleanStmt)
      ) {
        const ftsKey = meta.name.toLowerCase();
        if (ftsWithDirectDataInserts.has(ftsKey)) {
          strippedCount += 1;
          continue;
        }
        const valuesMatch = cleanStmt.match(
          /^INSERT(?:\s+OR\s+\w+)?\s+INTO\s+(?:['"`[]?main['"`\]]?\s*\.\s*)?['"`[]?[A-Za-z0-9_]+['"`\]]?(?:\s*\([^)]*\))?\s+(VALUES\s*\([\s\S]+\))\s*;?$/i,
        );
        if (valuesMatch) {
          const colList = ["rowid", ...meta.columns].map((c) => quoteIdent(c)).join(", ");
          const rewritten = `INSERT INTO ${quoteIdent(meta.name)}(${colList}) ${valuesMatch[1].replace(/;?$/, ";")}`;
          if (createdFts.has(ftsKey)) {
            kept.push(rewritten);
          } else {
            const list = pendingFtsInserts.get(ftsKey) ?? [];
            list.push(rewritten);
            pendingFtsInserts.set(ftsKey, list);
          }
          strippedCount += 1;
          continue;
        }
      }
      if (meta || FALLBACK_FTS5_SHADOW_RE.test(targetName)) {
        strippedCount += 1;
        continue;
      }
    }
    kept.push(ensureSemicolon(stmt));
  }

  for (const list of pendingFtsInserts.values()) {
    kept.push(...list);
  }

  const beforeCommitStmts = [];
  for (const meta of ftsMeta.values()) {
    if (meta.isContentless) continue;
    const rebuildStmt = `INSERT INTO ${quoteIdent(meta.name)}(${quoteIdent(meta.name)}) VALUES('rebuild');`;
    const alreadyPresent = kept.some((s) => {
      const clean = stripLeadingSqlComments(s);
      return (
        clean.toLowerCase().includes(meta.name.toLowerCase()) &&
        /VALUES\s*\(\s*'rebuild'\s*\)/i.test(clean)
      );
    });
    if (!alreadyPresent) {
      beforeCommitStmts.push(rebuildStmt);
    }
  }
  beforeCommitStmts.push(...deferredTriggers);

  if (beforeCommitStmts.length > 0) {
    let commitIdx = -1;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      if (/^(?:COMMIT|END)(?:\s+TRANSACTION)?\s*;?$/i.test(stripLeadingSqlComments(kept[i]))) {
        commitIdx = i;
        break;
      }
    }
    if (commitIdx !== -1) {
      kept.splice(commitIdx, 0, ...beforeCommitStmts);
    } else {
      kept.push(...beforeCommitStmts);
    }
  }

  const firstBeginIdx = kept.findIndex((s) =>
    /^BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?\s*;?$/i.test(
      stripLeadingSqlComments(s),
    ),
  );
  const searchEndForFkOff = firstBeginIdx === -1 ? kept.length : firstBeginIdx;
  const hasFkOffBeforeBegin = kept
    .slice(0, searchEndForFkOff)
    .some((s) =>
      /^PRAGMA\s+foreign_keys\s*=\s*(?:OFF|0|FALSE)\s*;?$/i.test(stripLeadingSqlComments(s)),
    );
  if (!hasFkOffBeforeBegin) {
    kept.unshift("PRAGMA foreign_keys = OFF;");
  }

  let lastCommitIdx = -1;
  for (let i = kept.length - 1; i >= 0; i -= 1) {
    if (/^(?:COMMIT|END)(?:\s+TRANSACTION)?\s*;?$/i.test(stripLeadingSqlComments(kept[i]))) {
      lastCommitIdx = i;
      break;
    }
  }
  const searchStartForFkOn = lastCommitIdx === -1 ? 0 : lastCommitIdx + 1;
  const hasFkOnAfterCommit = kept
    .slice(searchStartForFkOn)
    .some((s) =>
      /^PRAGMA\s+foreign_keys\s*=\s*(?:ON|1|TRUE)\s*;?$/i.test(stripLeadingSqlComments(s)),
    );
  if (!hasFkOnAfterCommit) {
    kept.push("PRAGMA foreign_keys = ON;");
  }

  const sql = `${kept.join("\n")}\n`;
  return {
    sql,
    fts_tables: [...ftsMeta.values()].map((m) => m.name).sort(),
    stripped_statements: strippedCount,
    sha256: sha256Hex(sql),
  };
}

function parseFlag(args, name) {
  const prefix = `${name}=`;
  const eq = args.find((a) => a.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
}

function runCli() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "Usage:",
        "  node scripts/backup-d1-fts5.mjs export --db <sqlite-path> --out-dir <dir> [--bookmark <hint>]",
        "  node scripts/backup-d1-fts5.mjs restore --in <dir-or-sql> --target-db <sqlite-path> [--overwrite]",
        "  node scripts/backup-d1-fts5.mjs verify --in <dir-or-sql>",
        "  node scripts/backup-d1-fts5.mjs sanitize --in <raw-d1-export.sql> --out <clean.sql>",
      ].join("\n"),
    );
    return;
  }

  if (command === "export") {
    const dbPath = parseFlag(args, "--db");
    const outDir = parseFlag(args, "--out-dir");
    const bookmarkHint = parseFlag(args, "--bookmark");
    const engine = parseFlag(args, "--engine") ?? "auto";
    if (!dbPath || !outDir) {
      throw new Error("export requires --db <sqlite-path> and --out-dir <dir>");
    }
    const bundle = exportSqliteWithoutFts(dbPath, { outDir, bookmarkHint, engine });
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "export",
          out_dir: resolve(outDir),
          sha256: bundle.sha256,
          tables: bundle.tables,
          fts_tables: bundle.fts_tables,
          excluded_shadow_tables: bundle.excluded_shadow_tables,
          row_counts: bundle.row_counts,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "restore") {
    const inPath = parseFlag(args, "--in");
    const targetDb = parseFlag(args, "--target-db");
    const overwrite = args.includes("--overwrite");
    const engine = parseFlag(args, "--engine") ?? "auto";
    if (!inPath || !targetDb) {
      throw new Error("restore requires --in <dir-or-sql> and --target-db <sqlite-path>");
    }
    const result = restoreSqliteWithFtsRebuild(inPath, targetDb, { overwrite, engine });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "verify") {
    const inPath = parseFlag(args, "--in");
    if (!inPath) {
      throw new Error("verify requires --in <dir-or-sql>");
    }
    const result = verifyBackupBundle(inPath);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "sanitize") {
    const inPath = parseFlag(args, "--in");
    const outPath = parseFlag(args, "--out");
    if (!inPath || !outPath) {
      throw new Error("sanitize requires --in <raw.sql> and --out <clean.sql>");
    }
    const rawSql = readFileSync(resolve(inPath), "utf8");
    const result = sanitizeD1SqlDump(rawSql);
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(resolve(outPath), result.sql, "utf8");
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "sanitize",
          out: resolve(outPath),
          fts_tables: result.fts_tables,
          stripped_statements: result.stripped_statements,
          sha256: result.sha256,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli();
  } catch (err) {
    console.error(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    process.exitCode = 1;
  }
}
