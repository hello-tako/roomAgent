import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "../../migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only Access application; the test signs tokens and serves its own JWKS.
            ACCESS_TEAM_DOMAIN: "https://roomagent-test.cloudflareaccess.com",
            ACCESS_AUD: "a".repeat(64),
            STAGING_OPERATOR_BOOTSTRAP: "enabled",
            STAGING_ACCOUNT_ID: "ef250a88911fd24073cb73d1c07e0218",
            STAGING_DATABASE_ID: "a6b8c2f6-d697-442b-8374-5006246324b2",
            STAGING_DATABASE_NAME: "ai-company-os-staging",
            BOOTSTRAP_LOCAL_HARNESS: "vitest",
            // Enabled exclusively in this disposable Worker to test audited one-use RPC.
            PLATFORM_BREAK_GLASS: "enabled",
            LOCAL_PRODUCT_FIXTURE: "enabled",
            // Enable V7 gateway routes in vitest; dedicated tests also verify V7_GATEWAY_ENABLED=0.
            V7_GATEWAY_ENABLED: "1",
            // W1-7 wall-clock p95 budget: strict 300ms locally, relaxed on noisy CI runners.
            KUMIRO_P95_BUDGET_MS:
              process.env.KUMIRO_P95_BUDGET_MS ?? (process.env.CI ? "1500" : "300"),
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // Cloudflare's Miniflare test environment shares the Workflow engine
      // across files. Running workflow-heavy files in parallel can reuse an
      // instance id while another file is still tearing down, producing
      // `instance.already_exists`, `Engine was never started`, and request
      // cancellation errors. Keep the API suite deterministic and let each
      // file finish its runtime teardown before the next file starts.
      fileParallelism: false,
      maxWorkers: 1,
      minWorkers: 1,
    },
  };
});
