import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each(["web", "landing"])(
  "keeps V6 translation opt-outs in the %s build",
  (surface) => {
    const out = mkdtempSync(join(tmpdir(), "kumiro-html-"));
    try {
      // Landing shares the template and must ignore even an inherited console opt-in.
      execFileSync(
        process.execPath,
        ["node_modules/vite/bin/vite.js", "build", "--outDir", out, "--logLevel", "error"],
        {
          cwd: new URL(`../../../${surface}/`, import.meta.url),
          env: {
            ...process.env,
            NODE_ENV: "production",
            VITE_SURFACE: "console",
            VITE_V7_UI_ENABLED: surface === "web" ? "0" : "1",
          },
        },
      );
      const html = readFileSync(join(out, "index.html"), "utf8");
      expect(html).toContain('<meta name="google" content="notranslate"');
      expect(html).not.toContain('name="kumiro-ui"');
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
