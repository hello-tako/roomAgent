import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import {
  evaluateRequiredSecrets,
  isFlagOn,
  loadWranglerVars,
  parseJsonc,
  requiredSecretsForVars,
} from "./preflight-v7-prod.mjs";

test("parseJsonc strips comments and trailing commas only outside strings and rejects unterminated comments", () => {
  const raw = `{
    // line comment with https://example.com
    "url": "https://api.example.test/v1,}",
    /* block comment */
    "arr": ["a,]", "b",],
    "nested": { "k": "v", },
  }`;
  const parsed = parseJsonc(raw);
  assert.equal(parsed.url, "https://api.example.test/v1,}");
  assert.deepEqual(parsed.arr, ["a,]", "b"]);
  assert.deepEqual(parsed.nested, { k: "v" });
  assert.throws(() => parseJsonc(`{"a": 1 /* unterminated`));
  assert.throws(() => parseJsonc(`{"a": 1/*sep*/2}`));
});

test("isFlagOn supports release bundle fallback and fails closed on any non-1 explicit value", () => {
  assert.equal(isFlagOn({}, "W1_SECURITY_HARDENING_ENABLED"), false);
  assert.equal(isFlagOn({ CORE_GATEWAY_ENABLED: "1" }, "W1_SECURITY_HARDENING_ENABLED"), true);
  for (const explicitOff of ["0", "false", "", "off"]) {
    assert.equal(
      isFlagOn(
        { CORE_GATEWAY_ENABLED: "1", W1_SECURITY_HARDENING_ENABLED: explicitOff },
        "W1_SECURITY_HARDENING_ENABLED",
      ),
      false,
    );
  }
});

test("requiredSecretsForVars enforces TOTP, KMS, Audit, and Webhook keys accurately", () => {
  const prodConfig = resolve("apps/api/wrangler.kumiro.jsonc");
  const vars = loadWranglerVars(prodConfig);
  const names = requiredSecretsForVars(vars).map((r) => r.name);
  assert.ok(names.includes("TOTP_ENCRYPTION_KEY"));
  assert.ok(names.includes("KMS_MASTER_KEK"));
  assert.ok(names.includes("AUDIT_CHAIN_KEY"));

  const missingEval = evaluateRequiredSecrets(vars, ["TOTP_ENCRYPTION_KEY"]);
  assert.equal(missingEval.ok, false);
  assert.deepEqual(missingEval.missing.map((m) => m.name).sort(), [
    "AUDIT_CHAIN_KEY",
    "KMS_MASTER_KEK",
  ]);

  const okEval = evaluateRequiredSecrets(vars, [
    "TOTP_ENCRYPTION_KEY",
    "KMS_MASTER_KEK",
    "AUDIT_CHAIN_KEY",
  ]);
  assert.equal(okEval.ok, true);
  assert.equal(okEval.missing.length, 0);

  // Verify M-5 additional secret-requiring flags and staging ENTERPRISE_SUITE_ENABLED=0
  assert.ok(
    requiredSecretsForVars({ V11_HOSTED_RUNNER_V2_ENABLED: "1" }).some(
      (r) => r.name === "KMS_MASTER_KEK",
    ),
  );
  for (const webhookFlag of [
    "W1_OBSERVABILITY_ADMIN_ENABLED",
    "W5_TOOL_CONNECTORS_ENABLED",
    "W6_PWA_PUSH_ENABLED",
    "W7_ENTERPRISE_ENABLED",
  ]) {
    assert.ok(
      requiredSecretsForVars({ [webhookFlag]: "1" }).some(
        (r) => r.name === "WEBHOOK_ENCRYPTION_KEY",
      ),
      `${webhookFlag} should require WEBHOOK_ENCRYPTION_KEY`,
    );
  }
  const stagingVars = loadWranglerVars(resolve("apps/api/wrangler.kumiro.staging.jsonc"));
  assert.equal(isFlagOn(stagingVars, "W7_ENTERPRISE_ENABLED"), false);
});

test("preflight CLI handles empty --available-secrets offline and rejects --local remote secret checks", () => {
  const script = resolve("scripts/preflight-v7-prod.mjs");
  const config = resolve("apps/api/wrangler.kumiro.jsonc");

  const passOut = execFileSync(
    process.execPath,
    [
      script,
      "--config",
      config,
      "--check-secrets-only",
      "--available-secrets",
      "TOTP_ENCRYPTION_KEY,KMS_MASTER_KEK,AUDIT_CHAIN_KEY",
    ],
    { encoding: "utf8" },
  );
  const passJson = JSON.parse(passOut);
  assert.equal(passJson.blockers, 0);
  assert.equal(passJson.secrets.ok, true);

  let emptyFailed = false;
  try {
    execFileSync(
      process.execPath,
      [script, "--config", config, "--check-secrets-only", "--available-secrets", ""],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    emptyFailed = true;
    assert.equal(err.status, 1);
    const out = JSON.parse(String(err.stdout));
    assert.equal(out.secrets.ok, false);
    assert.equal(out.secrets.missing.length, 3);
  }
  assert.equal(emptyFailed, true);

  let localFailed = false;
  try {
    execFileSync(
      process.execPath,
      [script, "--config", config, "--local", "--check-secrets-only"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (err) {
    localFailed = true;
    assert.equal(err.status, 1);
    assert.match(String(err.stderr), /--local cannot query remote wrangler secrets/);
  }
  assert.equal(localFailed, true);
});
