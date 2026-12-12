import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      ".hoplite/**",
      "**/.wrangler/**",
      "**/dist/**",
      "**/worker-configuration.d.ts",
      "**/vitest.config.ts",
      "handoff/**/private/**",
      "c1-operator/private/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["handoff/c1-a2/operator/**/*.mjs", "scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        AbortSignal: "readonly",
        Buffer: "readonly",
        console: "readonly",
        crypto: "readonly",
        fetch: "readonly",
        process: "readonly",
        URL: "readonly",
        TextDecoder: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      parserOptions: {
        projectService: {
          // Hark-owned staging entry points (PR #51) sit outside the app tsconfigs.
          allowDefaultProject: [
            "apps/admin/worker.kumiro.staging.ts",
            "apps/landing/worker.kumiro.staging.ts",
            "apps/web/worker.kumiro.staging.ts",
          ],
        },
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
);
