import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

const BRIDGE_TEMP_PREFIX = "kumiro-g7-bridge-";

function isSafeTempBridgeDir(targetPath) {
  if (typeof targetPath !== "string" || !targetPath) return false;
  const base = resolve(tmpdir());
  const resolved = resolve(targetPath);
  const rel = relative(base, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false;
  }
  return basename(resolved).startsWith(BRIDGE_TEMP_PREFIX);
}

export function cleanBridgeTempDirs(tempDirs = [], { cleanOrphans = false } = {}) {
  const candidates = new Set();
  for (const dir of tempDirs) {
    if (isSafeTempBridgeDir(dir)) {
      candidates.add(resolve(dir));
    }
  }
  if (cleanOrphans) {
    const base = resolve(tmpdir());
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(BRIDGE_TEMP_PREFIX)) {
          candidates.add(join(base, entry.name));
        }
      }
    } catch {
      // Ignore unreadable tmpdir entries.
    }
  }

  const cleaned = [];
  for (const dir of candidates) {
    try {
      rmSync(dir, { recursive: true, force: true });
      cleaned.push(dir);
    } catch {
      // Best-effort cleanup.
    }
  }
  return cleaned;
}

export async function revokeAgents(config, client, opts = {}) {
  const { orgId, modes, agents, run, allAgentCredentials } = config;
  const targetAgents = modes
    .map((mode) => ({ mode, employeeId: agents[mode] }))
    .filter((entry) => typeof entry.employeeId === "string" && entry.employeeId.length > 0);
  const targetAgentIds = new Set(targetAgents.map((entry) => entry.employeeId));

  const revoked = {
    push_targets: [],
    hosted_runners: [],
    sessions: [],
    tokens: [],
    temp_dirs: [],
  };

  for (const { mode, employeeId } of targetAgents) {
    const targets = await client.listPushTargets(orgId, employeeId);
    for (const target of targets) {
      const url = typeof target?.url === "string" ? target.url : "";
      const matches = allAgentCredentials || mode === "push" || url.includes("/webhook/push");
      if (!matches || typeof target?.id !== "string") continue;
      const res = await client.deletePushTarget(orgId, employeeId, target.id);
      if (res?.ok === true || !res?.not_found) {
        revoked.push_targets.push(target.id);
      }
    }

    if (allAgentCredentials || mode === "hosted_runner") {
      const runnerInfo = await client.getRunner(orgId, employeeId);
      if (runnerInfo?.runner) {
        const res = await client.deleteRunner(orgId, employeeId);
        if (res?.ok === true || !res?.not_found) {
          revoked.hosted_runners.push(employeeId);
        }
      }
    }

    if (allAgentCredentials || mode === "stream" || mode === "bridge") {
      const sessions = await client.listSessions(orgId, employeeId);
      for (const session of sessions) {
        if (typeof session?.id !== "string") continue;
        const res = await client.revokeSession(orgId, employeeId, session.id);
        if (res?.revoked === true || !res?.not_found) {
          revoked.sessions.push(session.id);
        }
      }
    }
  }

  if (targetAgentIds.size > 0) {
    const tokens = await client.listTokens(orgId);
    for (const token of tokens) {
      if (typeof token?.id !== "string" || token.revoked_at) continue;
      if (token.actor_type !== "employee" || !targetAgentIds.has(token.actor_id)) continue;
      const isG7Token = typeof token.name === "string" && token.name.startsWith("g7-agents-");
      if (!allAgentCredentials && !isG7Token) continue;
      const res = await client.revokeToken(orgId, token.id);
      if (res?.revoked === true || !res?.not_found) {
        revoked.tokens.push(token.id);
      }
    }
  }

  revoked.temp_dirs = cleanBridgeTempDirs(opts.tempDirs ?? [], {
    cleanOrphans: opts.cleanOrphans === true && (allAgentCredentials || modes.includes("bridge")),
  });

  return {
    ok: true,
    command: "revoke",
    org_id: orgId,
    run,
    all_agent_credentials: allAgentCredentials,
    revoked,
  };
}
