import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import { brandEnvironment, brandUrls } from "../../packages/domain/src/brand";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");

const api = "http://127.0.0.1:8787";

const LANDING_UNUSED_I18N_SECTIONS = new Set(["console", "w4", "w5", "w7"]);

function pruneLandingI18nObject(exprText: string): string {
  const wrapped = `const __d = ${exprText};`;
  const sf = ts.createSourceFile(
    "dict.ts",
    wrapped,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const stmt = sf.statements[0];
  if (!stmt || !ts.isVariableStatement(stmt)) return exprText;
  const init = stmt.declarationList.declarations[0]?.initializer;
  if (!init || !ts.isObjectLiteralExpression(init)) return exprText;
  const kept: string[] = [];
  for (const prop of init.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
          ? prop.name.text
          : prop.name.getText(sf);
      if (LANDING_UNUSED_I18N_SECTIONS.has(name)) continue;
    }
    kept.push(prop.getText(sf));
  }
  return `{\n${kept.join(",\n")}\n}`;
}

/**
 * Production bundle splitter for `shared/i18n.tsx`:
 * Keeps `EN`, `VI`, and `JA` verbatim in source (so AST parity audits & Vitest run synchronously),
 * while splitting `VI` and `JA` into on-demand virtual ESM chunks during `vite build`
 * and dropping console-only dictionary sections (`console`, `w4`, `w5`, `w7`) from landing builds.
 */
function lazyI18nLocales(): Plugin {
  const extracted: Record<"vi" | "ja", string> = { vi: "{}", ja: "{}" };
  let isLanding = false;
  return {
    name: "kumiro-lazy-i18n-locales",
    apply: "build",
    enforce: "pre",
    configResolved({ env }) {
      isLanding = env.VITE_SURFACE === "landing" || process.env.VITE_SURFACE === "landing";
    },
    resolveId(id) {
      if (id === "virtual:kumiro-i18n-vi" || id === "virtual:kumiro-i18n-ja") {
        return `\0${id}`;
      }
      return null;
    },
    load(id) {
      if (id === "\0virtual:kumiro-i18n-vi") {
        return `export default ${extracted.vi};`;
      }
      if (id === "\0virtual:kumiro-i18n-ja") {
        return `export default ${extracted.ja};`;
      }
      return null;
    },
    transform(code, id) {
      if (!id.endsWith("/src/shared/i18n.tsx") && !id.endsWith("\\src\\shared\\i18n.tsx")) {
        return null;
      }
      const sf = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const edits: Array<{ start: number; end: number; text: string }> = [];
      for (const stmt of sf.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const varName = decl.name.text;
          if (varName === "VI" || varName === "JA") {
            const rawObj = decl.initializer.getText(sf);
            const key = varName === "VI" ? "vi" : "ja";
            extracted[key] = isLanding ? pruneLandingI18nObject(rawObj) : rawObj;
            edits.push({ start: stmt.getStart(sf), end: stmt.getEnd(), text: "" });
          } else if (varName === "EN" && isLanding) {
            const pruned = pruneLandingI18nObject(decl.initializer.getText(sf));
            edits.push({
              start: decl.initializer.getStart(sf),
              end: decl.initializer.getEnd(),
              text: pruned,
            });
          } else if (varName === "DICTIONARIES") {
            edits.push({
              start: decl.initializer.getStart(sf),
              end: decl.initializer.getEnd(),
              text: "{ en: EN }",
            });
          } else if (varName === "LOCALE_LOADERS") {
            edits.push({
              start: decl.initializer.getStart(sf),
              end: decl.initializer.getEnd(),
              text: `{
  vi: () => import("virtual:kumiro-i18n-vi").then((m) => m.default as Dictionary),
  ja: () => import("virtual:kumiro-i18n-ja").then((m) => m.default as Dictionary),
}`,
            });
          }
        }
      }
      if (edits.length === 0) return null;
      let next = code;
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
      }
      return { code: next, map: null };
    },
  };
}

/**
 * One source tree, two deployable surfaces. `VITE_SURFACE=landing` builds kumiro.dev
 * (marketing + legal), anything else builds the console (console.kumiro.dev). The other
 * surface is dropped at build time, so the console never ships the Three.js hero.
 */
/** The console is private: keep it out of search indexes. */
function consoleNoIndex(): Plugin {
  let tags = "";
  let studio = false;
  return {
    name: "kumiro-console-noindex",
    configResolved({ env }) {
      if (env.VITE_SURFACE === "landing") return;
      tags = '<meta name="robots" content="noindex, nofollow" />';
      if (["1", "true"].includes(env.VITE_W6_PWA_PUSH_ENABLED ?? "0")) {
        tags += '\n    <link rel="manifest" href="/manifest.webmanifest" />';
      }
      studio = ["1", "true"].includes(env.VITE_V7_UI_ENABLED ?? "");
      if (studio) tags += '\n    <meta name="kumiro-ui" content="v7" />';
    },
    transformIndexHtml(html) {
      return tags ? html.replace("<head>", `<head>\n    ${tags}`) : html;
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [lazyI18nLocales(), react(), tailwindcss(), consoleNoIndex()],
  // Only this build's origins are compiled in (not the whole brand table).
  define: {
    __KUMIRO_ORIGINS__: JSON.stringify(
      brandUrls(brandEnvironment(process.env.VITE_BRAND_ENV, command === "serve")),
    ),
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1400,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(react|react-dom|react-router|react-router-dom|scheduler)\//.test(
              id,
            )
          )
            return "vendor-react";
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/orgs": { target: api, ws: true },
      "/oauth": api,
      "/billing": api,
      "/health": api,
    },
  },
}));
