#!/usr/bin/env node
import { existsSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const distCli = resolve(here, "../dist/cli.js");
const srcCli = resolve(here, "../src/cli.ts");
const entry = existsSync(distCli) ? distCli : srcCli;

const mod = await import(entry);
const exitCode = await mod.runCli(process.argv.slice(2));
process.exitCode = typeof exitCode === "number" ? exitCode : 0;
