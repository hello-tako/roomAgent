import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { setTimeout } from "node:timers";

const mode = process.argv[2] ?? "ok";
const promptPath = process.argv[3] ?? "";

if (mode === "sleep") {
  setTimeout(() => {}, 60_000);
} else if (mode === "out_of_lease") {
  writeFileSync("README.md", "unauthorized edit\n", "utf8");
  execFileSync("git", ["add", "README.md"]);
  execFileSync("git", ["commit", "-m", "out of lease edit"]);
} else {
  const prompt = promptPath ? readFileSync(promptPath, "utf8") : "";
  const scope = prompt.split("## Leased Paths (STRICT BOUNDARY)")[1]?.split("\n##")[0] ?? "";
  const target = scope.includes("src/alpha/**") ? "src/alpha/a.ts" : "src/beta/b.ts";
  writeFileSync(target, "export const updated = true;\n", "utf8");
  execFileSync("git", ["add", target]);
  execFileSync("git", ["commit", "-m", "mock agent update"]);
}
