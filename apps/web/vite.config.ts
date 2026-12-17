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

const I18N_LOCALE_FILES: ReadonlyArray<readonly [suffix: string, exportName: "EN" | "VI" | "JA"]> =
  [
    ["/src/shared/i18n/en.ts", "EN"],
    ["/src/shared/i18n/vi.ts", "VI"],
    ["/src/shared/i18n/ja.ts", "JA"],
  ];

/**
 * Production bundle splitter for `shared/i18n/`:
 * Keeps `EN`, `VI`, and `JA` verbatim and synchronously wired in source (so AST parity audits,
 * Vitest, and dev run synchronously), while rewriting `shared/i18n/index.tsx` during `vite build`
 * to load `./vi` and `./ja` on demand via dynamic `import()` and dropping console-only dictionary
 * sections (`console`, `w4`, `w5`, `w7`) from `en.ts`, `vi.ts`, and `ja.ts` in landing builds.
 */
function lazyI18nLocales(): Plugin {
  let isLanding = false;
  return {
    name: "kumiro-lazy-i18n-locales",
    apply: "build",
    enforce: "pre",
    configResolved({ env }) {
      isLanding = env.VITE_SURFACE === "landing" || process.env.VITE_SURFACE === "landing";
    },
    transform(code, id) {
      const cleanId = (id.split(/[?#]/)[0] ?? "").replace(/\\/g, "/");
      const edits: Array<{ start: number; end: number; text: string }> = [];

      if (cleanId.endsWith("/src/shared/i18n/index.tsx")) {
        const sf = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        for (const stmt of sf.statements) {
          if (
            ts.isImportDeclaration(stmt) &&
            ts.isStringLiteral(stmt.moduleSpecifier) &&
            (stmt.moduleSpecifier.text === "./vi" || stmt.moduleSpecifier.text === "./ja")
          ) {
            edits.push({ start: stmt.getStart(sf), end: stmt.getEnd(), text: "" });
            continue;
          }
          if (!ts.isVariableStatement(stmt)) continue;
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
            if (decl.name.text === "DICTIONARIES") {
              edits.push({
                start: decl.initializer.getStart(sf),
                end: decl.initializer.getEnd(),
                text: "{ en: EN }",
              });
            } else if (decl.name.text === "LOCALE_LOADERS") {
              edits.push({
                start: decl.initializer.getStart(sf),
                end: decl.initializer.getEnd(),
                text: `{
  vi: () => import("./vi").then((m) => m.VI),
  ja: () => import("./ja").then((m) => m.JA),
}`,
              });
            }
          }
        }
      } else if (isLanding) {
        const localeEntry = I18N_LOCALE_FILES.find(([suffix]) => cleanId.endsWith(suffix));
        if (!localeEntry) return null;
        const [, exportName] = localeEntry;
        const sf = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        for (const stmt of sf.statements) {
          if (!ts.isVariableStatement(stmt)) continue;
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === exportName && decl.initializer) {
              edits.push({
                start: decl.initializer.getStart(sf),
                end: decl.initializer.getEnd(),
                text: pruneLandingI18nObject(decl.initializer.getText(sf)),
              });
            }
          }
        }
      } else {
        return null;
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
 * surface is dropped at build time, so the console never ships marketing landing code.
 */
/** The console is private: keep it out of search indexes. */
function consoleNoIndex(): Plugin {
  let tags = "";
  return {
    name: "kumiro-console-noindex",
    configResolved({ env }) {
      if (env.VITE_SURFACE === "landing") return;
      tags = '<meta name="robots" content="noindex, nofollow" />';
      if (["1", "true"].includes(env.VITE_W6_PWA_PUSH_ENABLED ?? "0")) {
        tags += '\n    <link rel="manifest" href="/manifest.webmanifest" />';
      }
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
