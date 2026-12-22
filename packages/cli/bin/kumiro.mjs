#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const built = resolve(here, "../dist/cli.js");

if (!existsSync(built)) {
  process.stderr.write(
    "Kumiro CLI bundle not found at dist/cli.js. Run `pnpm --filter @kumiro/cli build` first.\n",
  );
  process.exit(1);
}

const mod = await import(pathToFileURL(built).href);
const code = await mod.runKumiroCli(process.argv.slice(2));
process.exitCode = typeof code === "number" ? code : 0;
