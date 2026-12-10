import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/worktree.js";

export interface TempGitRepoFixture {
  rootDir: string;
  bareDir: string;
  repoDir: string;
  worktreeDir: string;
  statePath: string;
}

export async function createTempGitRepoFixture(): Promise<TempGitRepoFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), "roomagent-bridge-int-"));
  const bareDir = join(rootDir, "origin.git");
  const repoDir = join(rootDir, "repo");
  const worktreeDir = join(rootDir, "wt");
  const statePath = join(rootDir, "state.json");

  mkdirSync(bareDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  await runGit(["init", "--bare", "-b", "main"], bareDir);
  await runGit(["init", "-b", "main"], repoDir);
  await runGit(["config", "user.email", "bridge-test@example.test"], repoDir);
  await runGit(["config", "user.name", "Bridge Test"], repoDir);

  mkdirSync(join(repoDir, "src", "alpha"), { recursive: true });
  mkdirSync(join(repoDir, "src", "beta"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Mock Repo\n", "utf8");
  writeFileSync(join(repoDir, "src", "alpha", "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(repoDir, "src", "beta", "b.ts"), "export const b = 1;\n", "utf8");

  await runGit(["add", "."], repoDir);
  await runGit(["commit", "-m", "initial commit"], repoDir);
  await runGit(["remote", "add", "origin", bareDir], repoDir);
  await runGit(["push", "-u", "origin", "main"], repoDir);

  return { rootDir, bareDir, repoDir, worktreeDir, statePath };
}
