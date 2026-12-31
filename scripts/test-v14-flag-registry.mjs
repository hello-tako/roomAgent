import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// V14 flags are read ad hoc by each module (not via ULTRA_FLAGS), so docs/flags.md is the only list.
// This guard keeps that list and the runtime source in sync.

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REGISTRY_PATH = resolve(ROOT_DIR, "docs/flags.md");
const SOURCE_ROOTS = ["apps", "packages", "durable-objects"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".wrangler",
  "test",
  "tests",
  "test-results",
  "playwright-report",
]);
const SOURCE_FILE = /\.(?:ts|tsx|mts|mjs|js)$/;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/;
const FLAG_NAME = /\bKUMIRO_V14_[A-Z0-9_]+\b/g;
const REGISTRY_ROW = /^\|\s*`(KUMIRO_V14_[A-Z0-9_]+)`\s*\|/gm;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(join(dir, entry.name));
    } else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      yield join(dir, entry.name);
    }
  }
}

/** Flag name -> runtime files mentioning it. */
function sourceFlags() {
  const found = new Map();
  for (const root of SOURCE_ROOTS) {
    for (const file of walk(resolve(ROOT_DIR, root))) {
      for (const [name] of readFileSync(file, "utf8").matchAll(FLAG_NAME)) {
        if (!found.has(name)) found.set(name, new Set());
        found.get(name).add(relative(ROOT_DIR, file));
      }
    }
  }
  return found;
}

function registryRows() {
  return [...readFileSync(REGISTRY_PATH, "utf8").matchAll(REGISTRY_ROW)].map(([, name]) => name);
}

test("every KUMIRO_V14_* name in runtime source has a row in docs/flags.md", () => {
  const rows = new Set(registryRows());
  const missing = [...sourceFlags()]
    .filter(([name]) => !rows.has(name))
    .map(([name, files]) => `${name} (${[...files].sort().join(", ")})`);
  assert.deepEqual(
    missing,
    [],
    `Add these flags to the V14 table in docs/flags.md:\n${missing.join("\n")}`,
  );
});

test("every V14 row in docs/flags.md names a flag that exists in runtime source", () => {
  const inSource = sourceFlags();
  const stale = registryRows().filter((name) => !inSource.has(name));
  assert.deepEqual(stale, [], `Remove or fix stale V14 rows in docs/flags.md: ${stale.join(", ")}`);
});

test("V14 registry rows are unique", () => {
  const seen = new Set();
  const duplicates = registryRows().filter((name) =>
    seen.has(name) ? true : (seen.add(name), false),
  );
  assert.deepEqual(duplicates, []);
});
