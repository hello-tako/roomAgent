import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

test("production workflow is fail-closed around migration apply", () => {
  const workflow = readFileSync(resolve(".github/workflows/deploy-prod.yml"), "utf8");
  assert.match(workflow, /Missing production D1 identity evidence/);
  assert.match(workflow, /Missing verified pre-migration recovery bookmark/);
  assert.match(workflow, /confirm_production must be DEPLOY_PRODUCTION/);
  assert.match(workflow, /scripts\/capture-d1-evidence\.py/);
  assert.match(workflow, /d1_preflight\.py verify --environment production/);
  assert.match(workflow, /PROD_D1_EVIDENCE_DIR\/account\.json/);
  assert.match(workflow, /PROD_D1_EVIDENCE_DIR\/ledger\.json/);
  assert.match(workflow, /PROD_D1_EVIDENCE_DIR\/schema\.json/);
  assert.match(workflow, /PROD_D1_EVIDENCE_DIR\/foreign_keys\.json/);
  const applyAt = workflow.indexOf("wrangler d1 migrations apply");
  const producerAt = workflow.indexOf("Produce production D1 target identity");
  const captureAt = workflow.indexOf("scripts/capture-d1-evidence.py", producerAt);
  const preflightAt = workflow.indexOf("d1_preflight.py verify", captureAt);
  assert.ok(
    producerAt >= 0 && producerAt < captureAt,
    "target producer must precede remote capture",
  );
  assert.ok(captureAt < preflightAt, "remote evidence capture must precede preflight");
  assert.ok(preflightAt >= 0 && preflightAt < applyAt, "preflight must precede migration apply");
  const postCaptureAt = workflow.indexOf("Capture production D1 postflight evidence");
  const postVerifyAt = workflow.indexOf(
    "Verify production D1 postflight evidence before promotion",
  );
  const deployAt = workflow.indexOf("Deploy or dry-run production Workers");
  assert.ok(postCaptureAt >= applyAt && postCaptureAt < postVerifyAt);
  assert.ok(postVerifyAt < deployAt, "postflight must precede Worker promotion");
  assert.doesNotMatch(workflow, /D1_EVIDENCE_INPUT_DIR/);
  assert.match(workflow, /prod-d1-preflight-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /prod-d1-postflight-\$\{\{ github\.run_id \}\}/);
});

test("staging workflow requires explicit approval and gates migration on captured evidence", () => {
  const workflow = readFileSync(resolve(".github/workflows/deploy-staging.yml"), "utf8");
  assert.match(workflow, /candidate_sha/);
  assert.match(workflow, /full 40-character commit SHA/);
  assert.match(workflow, /confirm_staging must be DEPLOY_STAGING/);
  assert.match(workflow, /scripts\/capture-d1-evidence\.py/);
  const producerAt = workflow.indexOf("Produce staging D1 target identity");
  const captureAt = workflow.indexOf("scripts/capture-d1-evidence.py", producerAt);
  const applyAt = workflow.indexOf("wrangler d1 migrations apply");
  const verifyAt = workflow.indexOf("d1_preflight.py verify --environment staging", captureAt);
  assert.ok(producerAt >= 0 && producerAt < captureAt);
  assert.ok(captureAt < verifyAt);
  assert.ok(verifyAt >= 0 && verifyAt < applyAt);
  const postCaptureAt = workflow.indexOf("Capture staging D1 postflight evidence");
  const postVerifyAt = workflow.indexOf("Verify staging D1 integrity after migrations");
  const deployAt = workflow.indexOf("Deploy or dry-run staging Workers");
  assert.ok(postCaptureAt >= applyAt && postCaptureAt < postVerifyAt);
  assert.ok(postVerifyAt < deployAt, "postflight must precede Worker promotion");
  assert.match(workflow, /Missing staging D1 evidence:/);
  assert.match(workflow, /Verify staging D1 integrity after migrations/);
  assert.doesNotMatch(workflow, /D1_EVIDENCE_INPUT_DIR/);
  assert.match(workflow, /staging-d1-preflight-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /staging-d1-postflight-\$\{\{ github\.run_id \}\}/);
});
