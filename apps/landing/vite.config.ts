import { resolveSiteUrl } from "./src/site-url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const files = ["robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt"];
export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, root, "VITE_");
  const SITE_URL = resolveSiteUrl(env.VITE_SITE_URL, env.VITE_BRAND_ENV, command === "serve");
  const render = (value: string) => value.replaceAll("__SITE_URL__", SITE_URL);
  const renderFile = (name: string) =>
    render(readFileSync(new URL(`./seo-templates/${name}`, import.meta.url), "utf8"));
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "landing-site-urls",
        transformIndexHtml: render,
        generateBundle() {
          for (const name of files)
            this.emitFile({ type: "asset", fileName: name, source: renderFile(name) });
        },
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const name = (req.url || "").split("?")[0]?.slice(1) ?? "";
            if (!files.includes(name)) return next();
            res.setHeader(
              "Content-Type",
              name.endsWith(".xml")
                ? "application/xml; charset=utf-8"
                : "text/plain; charset=utf-8",
            );
            res.end(renderFile(name));
          });
        },
      },
    ],
    server: { host: "127.0.0.1", port: 5174 },
  };
});
