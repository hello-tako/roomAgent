import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each([
  { surface: "web", v7: "0", label: "web (classic)" },
  { surface: "web", v7: "1", label: "web (v7 studio)" },
  { surface: "landing", v7: "1", label: "landing" },
])(
  "keeps translate=no and notranslate consistently at root in the $label build",
  ({ surface, v7 }) => {
    const out = mkdtempSync(join(tmpdir(), "kumiro-html-"));
    try {
      // Both landing and console (classic + studio) must keep Safari translate opt-outs at root.
      execFileSync(
        process.execPath,
        ["node_modules/vite/bin/vite.js", "build", "--outDir", out, "--logLevel", "error"],
        {
          cwd: new URL(`../../../${surface}/`, import.meta.url),
          env: {
            ...process.env,
            NODE_ENV: "production",
            VITE_SURFACE: surface === "landing" ? "landing" : "console",
            VITE_V7_UI_ENABLED: v7,
          },
        },
      );
      const html = readFileSync(join(out, "index.html"), "utf8");
      expect(html).toContain('<meta name="google" content="notranslate"');
      expect(html).not.toContain('translate="yes"');
      for (const tag of [/<html\b[^>]*>/, /<body\b[^>]*>/, /<div\b[^>]*id="root"[^>]*>/]) {
        const element = html.match(tag)?.[0];
        expect(element).toContain('translate="no"');
        expect(element).toMatch(/class="[^"]*\bnotranslate\b/);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
  60000,
);
