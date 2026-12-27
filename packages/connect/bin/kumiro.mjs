#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const distCli = resolve(here, "../dist/kumiro-cli.js");
const srcCli = resolve(here, "../src/kumiro-cli.ts");
const entry = existsSync(distCli) ? distCli : srcCli;

const mod = await import(entry);
const exitCode = await mod.runKumiroCli(process.argv.slice(2));
process.exitCode = typeof exitCode === "number" ? exitCode : 0;
