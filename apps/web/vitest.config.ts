import { defineConfig } from "vitest/config";
import { brandUrls } from "../../packages/domain/src/brand";

export default defineConfig({
  define: { __KUMIRO_ORIGINS__: JSON.stringify(brandUrls("prod-kumiro")) },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
