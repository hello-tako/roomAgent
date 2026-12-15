import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_OUT_PATH,
  findChangelogSecurityViolations,
  generateChangelogEntries,
  validateChangelogEntries,
} from "./generate-changelog.mjs";

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const GENERATOR_SCRIPT = resolve(ROOT_DIR, "scripts/generate-changelog.mjs");

test("deterministic generation sorts newest-first and produces identical output on repeated runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "kumiro-chg-det-"));
  try {
    const inputPath = join(dir, "commits.json");
    const outPath1 = join(dir, "out1.json");
    const outPath2 = join(dir, "out2.json");

    const sampleInput = [
      {
        pr: 101,
        title: "Add room summary export",
        wave: "W3",
        category: "feature",
        merged_at: "2026-12-01T10:00:00Z",
      },
      {
        pr: 205,
        title: "Improve quickstart CLI docs",
        wave: "W8",
        category: "docs",
        merged_at: "2026-12-10T12:00:00Z",
      },
      {
        pr: 150,
        title: "Reduce worker cold-start latency",
        wave: "W5",
        category: "perf",
        merged_at: "2026-12-05T08:30:00Z",
      },
    ];
    writeFileSync(inputPath, JSON.stringify(sampleInput), "utf8");

    const r1 = spawnSync(
      process.execPath,
      [GENERATOR_SCRIPT, "--input", inputPath, "--out", outPath1],
      {
        encoding: "utf8",
      },
    );
    const r2 = spawnSync(
      process.execPath,
      [GENERATOR_SCRIPT, "--input", inputPath, "--out", outPath2],
      {
        encoding: "utf8",
      },
    );
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r2.status, 0, r2.stderr);

    const raw1 = readFileSync(outPath1, "utf8");
    const raw2 = readFileSync(outPath2, "utf8");
    assert.equal(raw1, raw2);

    const parsed = JSON.parse(raw1);
    assert.equal(parsed.entries.length, 3);
    assert.deepEqual(
      parsed.entries.map((e) => e.pr_number),
      [205, 150, 101],
    );
    assert.equal(parsed.entries[1].category, "improvement");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security scrubbing omits sensitive commits and redacts leaked emails/secrets/IDs", () => {
  const secretSample = ["sk", "test", "abcdefghijklmnop1234"].join("_");
  const fakeOrgId = "org_" + "ab".repeat(16);
  const rawItems = [
    {
      pr: 901,
      title: "Fix CVE-2026-42421 XSS vulnerability in preview pane",
      wave: "W8",
      category: "reliability",
      merged_at: "2026-12-14T10:00:00Z",
    },
    {
      pr: 902,
      title: "Patch SSRF bypass and SQLi exploit path",
      wave: "W8",
      category: "reliability",
      merged_at: "2026-12-14T11:00:00Z",
    },
    {
      pr: 903,
      title: `Improve webhook status cards for owner@kumiro.example on ${fakeOrgId} using ${secretSample}`,
      wave: "W8",
      category: "improvement",
      merged_at: "2026-12-14T12:00:00Z",
    },
  ];

  const entries = generateChangelogEntries(rawItems);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].pr_number, 903);
  assert.ok(!entries[0].title_en.includes("owner@kumiro.example"));
  assert.ok(!entries[0].title_en.includes(fakeOrgId));
  assert.ok(!entries[0].title_en.includes(secretSample));
  assert.equal(findChangelogSecurityViolations(entries).length, 0);
});

test("committed docs/changelog/entries.json has full 3-locale completeness and passes --check", () => {
  const raw = JSON.parse(readFileSync(DEFAULT_OUT_PATH, "utf8"));
  assert.ok(Array.isArray(raw.entries) && raw.entries.length >= 1);

  for (const entry of raw.entries) {
    for (const key of [
      "id",
      "slug",
      "version_tag",
      "category",
      "title_en",
      "title_vi",
      "title_ja",
      "summary_en",
      "summary_vi",
      "summary_ja",
      "published_at",
    ]) {
      assert.equal(typeof entry[key], "string", `Expected string ${key}`);
      assert.ok(entry[key].trim().length > 0, `Expected non-empty ${key}`);
    }
  }

  const check = validateChangelogEntries(raw.entries);
  assert.equal(check.ok, true, JSON.stringify(check.violations));

  const cliCheck = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--check"], { encoding: "utf8" });
  assert.equal(cliCheck.status, 0, cliCheck.stderr);
});

test("--check exits non-zero on security internals, raw emails, secret patterns, forbidden phrases, or missing locale", () => {
  const dir = mkdtempSync(join(tmpdir(), "kumiro-chg-chk-"));
  try {
    const baseEntry = {
      id: "chg_test1",
      slug: "test-entry",
      version_tag: "v0.8.0",
      category: "docs",
      published_at: "2026-12-15T00:00:00Z",
      title_en: "Docs update",
      title_vi: "Cập nhật tài liệu",
      title_ja: "ドキュメント更新",
      summary_en: "Updated docs.",
      summary_vi: "Đã cập nhật tài liệu.",
      summary_ja: "ドキュメントを更新しました。",
    };

    const badCases = [
      { ...baseEntry, title_en: "Mitigate CVE-2026-9999 vulnerability" },
      { ...baseEntry, summary_en: "Prevent SSRF and XSS exploit paths" },
      { ...baseEntry, summary_en: "Contact ops@kumiro.example for access" },
      { ...baseEntry, summary_en: `Key ${["ghp", "1234567890abcdef123456"].join("_")} rotated` },
      { ...baseEntry, summary_en: `Verified ${["production", "ready"].join(" ")} status` },
      { ...baseEntry, summary_en: `Marked ${["E2E", "pass"].join(" ")} locally` },
      {
        ...baseEntry,
        summary_vi: ["đã", "kiểm", "chứng", "trên", "staging"].join(" "),
      },
      { ...baseEntry, title_ja: "" },
    ];

    for (let i = 0; i < badCases.length; i += 1) {
      const target = join(dir, `bad-${i}.json`);
      writeFileSync(target, JSON.stringify({ entries: [badCases[i]] }), "utf8");
      const res = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--check", "--out", target], {
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `Expected non-zero exit for badCase[${i}]`);
    }

    const invalidDateCheck = validateChangelogEntries([
      { ...baseEntry, published_at: "not-a-date" },
    ]);
    assert.equal(invalidDateCheck.ok, false);
    assert.equal(invalidDateCheck.violations[0]?.rule, "invalid_date");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
