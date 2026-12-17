import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { brandEnvironment, brandUrls } from "../../packages/domain/src/brand";

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL(".", import.meta.url)), "VITE_");
  return {
    plugins: [react()],
    // Only this build's origins are compiled in (not the whole brand table).
    define: {
      __KUMIRO_ORIGINS__: JSON.stringify(
        brandUrls(brandEnvironment(env.VITE_BRAND_ENV, command === "serve")),
      ),
    },
  };
});
