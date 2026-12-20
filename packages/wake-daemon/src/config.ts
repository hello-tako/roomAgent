import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";

const adapterSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("llm_api"),
    provider: z.enum(["openai", "gemini", "anthropic"]),
    model: z.string().min(1),
    api_key_env: z.string().min(1),
    max_tool_steps: z.number().int().min(1).max(64).default(12),
  }),
  z.object({
    kind: z.literal("cli_process"),
    command: z.enum(["codex", "claude", "gemini"]),
    args: z.array(z.string()).default([]),
    repo_root: z.string().min(1),
    worktree_dir: z.string().min(1),
    timeout_ms: z.number().int().positive().default(300_000),
  }),
  z.object({
    kind: z.literal("webhook"),
    url_env: z.string().min(1),
    signing_secret_env: z.string().min(1),
    timeout_ms: z.number().int().positive().default(30_000),
  }),
]);
export const configSchema = z.object({
  mcp_url: z
    .string()
    .url()
    .refine((v) => {
      const u = new URL(v);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        u.pathname === "/mcp" &&
        ["", "?mode=join_code"].includes(u.search)
      );
    }),
  state_db_path: z.string().min(1),
  coalesce_window_ms: z.number().int().min(500).max(10_000).default(1_500),
  max_coalesce_delay_ms: z.number().int().min(1_500).max(30_000).default(5_000),
  breakers: z
    .object({
      max_autonomous_hops: z.number().int().min(1).max(20).default(8),
      max_idle_pair_turns: z.number().int().min(1).max(20).default(3),
      max_review_rounds: z.number().int().min(1).max(10).default(3),
      max_wakes_per_minute_per_room: z.number().int().positive().default(12),
      burst: z.number().int().positive().default(4),
    })
    .default({}),
  reviewer_by_room: z.record(z.string()).default({}),
  webhook_server: z
    .object({
      host: z.string().min(1).default("127.0.0.1"),
      port: z.number().int().min(1).max(65535).default(8788),
      secret_env: z.string().min(1).default("KUMIRO_WAKE_WEBHOOK_SECRET"),
    })
    .optional(),
  agents: z
    .array(
      z
        .object({
          name: z.string().min(1),
          employee_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
          role: z.string().min(1).optional(),
          priority: z.number().int().min(-100).max(100).default(0),
          auto_claim_skills: z.array(z.string()).default([]),
          bearer_env: z.string().min(1),
          rooms: z.array(z.string().min(1)).min(1),
          adapter: adapterSchema,
        })
        .strict(),
    )
    .min(1),
});
export type WakeDaemonConfig = z.infer<typeof configSchema>;
export function loadConfig(raw: unknown): WakeDaemonConfig {
  const config = configSchema.strict().parse(raw);
  if (new Set(config.agents.map((a) => a.employee_id)).size !== config.agents.length)
    throw new Error("DUPLICATE_AGENT");
  return config;
}
export function bearerFor(agent: WakeDaemonConfig["agents"][number]): string {
  const bearer = process.env[agent.bearer_env];
  if (!bearer) {
    const path = join(homedir(), ".kumiro", agent.employee_id + ".json");
    const st = lstatSync(path);
    if (!st.isFile() || st.mode & 0o077) throw new Error("UNSAFE_SESSION_FILE");
    return z
      .object({ employee_id: z.literal(agent.employee_id), bearer: z.string().min(1) })
      .parse(JSON.parse(readFileSync(path, "utf8"))).bearer;
  }
  return bearer;
}
