import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { isLoopbackHostname, validateLlmBaseUrl } from "./ssrf.js";

export const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const RESERVED_LLM_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "anthropic-version",
  "host",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "cookie",
  "session",
  "bearer",
  "x-employee-id",
]);

const llmApiAdapterSchema = z
  .object({
    kind: z.literal("llm_api"),
    provider: z.enum(["openai", "openai_compatible", "gemini", "anthropic"]),
    model: z.string().min(1),
    api_key_env: z.string().min(1).optional(),
    base_url: z.string().url().optional(),
    allow_loopback_http: z.boolean().default(false),
    extra_headers: z.record(z.string()).optional(),
    max_tool_steps: z.number().int().min(1).max(64).default(12),
    max_mentions: z.number().int().min(1).max(10).default(5),
  })
  .strict();

const adapterSchema = z
  .discriminatedUnion("kind", [
    llmApiAdapterSchema,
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
  ])
  .superRefine((val, ctx) => {
    if (val.kind !== "llm_api") return;
    if (val.provider === "openai_compatible" && !val.base_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["base_url"],
        message: "base_url is required when provider is openai_compatible",
      });
    }
    if ((val.provider === "gemini" || val.provider === "anthropic") && val.base_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["base_url"],
        message: "base_url is only supported for openai and openai_compatible providers",
      });
    }
    let validatedBaseUrl: URL | null = null;
    if (val.base_url) {
      try {
        validatedBaseUrl = validateLlmBaseUrl(val.base_url, val.allow_loopback_http);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["base_url"],
          message: "base_url failed SSRF/URL validation",
        });
      }
    }
    const canOmitApiKey =
      val.allow_loopback_http &&
      validatedBaseUrl !== null &&
      isLoopbackHostname(validatedBaseUrl.hostname);
    if (!val.api_key_env && !canOmitApiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["api_key_env"],
        message:
          "api_key_env is required unless base_url is a loopback endpoint with allow_loopback_http",
      });
    }
    if (val.extra_headers) {
      for (const [key, value] of Object.entries(val.extra_headers)) {
        if (!HEADER_NAME_RE.test(key) || RESERVED_LLM_HEADERS.has(key.toLowerCase())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["extra_headers", key],
            message: `Invalid or reserved header name: ${key}`,
          });
        }
        if (/[\r\n\0]/.test(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["extra_headers", key],
            message: "Header value must not contain CR, LF, or NUL characters",
          });
        }
      }
    }
  });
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
