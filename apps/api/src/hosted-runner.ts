import { redactSecrets } from "@ai-company/domain";
import type { Hono } from "hono";
import { resolveEntitlement, type Entitlement } from "./entitlements";
import {
  backoffDelaySeconds,
  jsonErr,
  makeG2Id,
  readJsonObj,
  recordPushDeadLetter,
  requireManagedEmployee,
  type HostedRunnerQueueJob,
} from "./push-queue";
import { saveParticipantMode } from "./sse-stream";
import {
  assertSafeWebhookUrl,
  fetchWithTimeout,
  protectSigningSecret,
  resolveAndAssertSafeWebhookUrl,
  revealSigningSecret,
} from "./webhooks-route";

type ApiApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
export type RunnerProvider = "openai" | "anthropic" | "gemini" | "openai_compatible";
const PROVIDERS = new Set<RunnerProvider>(["openai", "anthropic", "gemini", "openai_compatible"]);

const SQL = {
  getActive: `SELECT id, provider, model, base_url, api_key_enc, system_prompt, max_tokens, monthly_budget_cents FROM hosted_agent_runners WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
  getAdmin: `SELECT id, employee_id, provider, model, base_url, api_key_hint, system_prompt, max_tokens, monthly_budget_cents, status, created_at, updated_at FROM hosted_agent_runners WHERE org_id = ? AND employee_id = ?`,
  recentRuns: `SELECT COUNT(*) AS cnt FROM hosted_runner_runs WHERE org_id = ? AND room_id = ? AND status = 'completed' AND created_at >= ?`,
  insertRun: `INSERT OR IGNORE INTO hosted_runner_runs (id, org_id, room_id, employee_id, trigger_seq, provider, model, status, period_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
  getRun: `SELECT id, status FROM hosted_runner_runs WHERE org_id = ? AND room_id = ? AND employee_id = ? AND trigger_seq = ?`,
  monthUsage: `SELECT COUNT(*) AS runs, COALESCE(SUM(estimated_cost_cents), 0) AS cost_cents FROM hosted_runner_runs WHERE org_id = ? AND employee_id = ? AND period_key = ? AND status = 'completed'`,
  completeRun: `UPDATE hosted_runner_runs SET status = 'completed', prompt_tokens = ?, completion_tokens = ?, estimated_cost_cents = ?, completed_at = ? WHERE org_id = ? AND room_id = ? AND employee_id = ? AND trigger_seq = ?`,
  endRun: `UPDATE hosted_runner_runs SET status = ?, error_code = ?, completed_at = ? WHERE org_id = ? AND room_id = ? AND employee_id = ? AND trigger_seq = ?`,
  upsertRunner: `INSERT INTO hosted_agent_runners (id, org_id, employee_id, provider, model, base_url, api_key_enc, api_key_hint, system_prompt, max_tokens, monthly_budget_cents, status, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(org_id, employee_id) DO UPDATE SET provider = excluded.provider, model = excluded.model, base_url = excluded.base_url, api_key_enc = excluded.api_key_enc, api_key_hint = excluded.api_key_hint, system_prompt = excluded.system_prompt, max_tokens = excluded.max_tokens, monthly_budget_cents = excluded.monthly_budget_cents, status = excluded.status, updated_at = excluded.updated_at`,
} as const;

export function hostedRunnerPlanCaps(ent: Entitlement) {
  if (ent.tier === "team")
    return { maxRunsPerMonth: 5_000 * ent.seats, maxBudgetCents: 25_000 * ent.seats };
  if (ent.tier === "pro") return { maxRunsPerMonth: 1_000, maxBudgetCents: 5_000 };
  return { maxRunsPerMonth: 50, maxBudgetCents: 500 };
}

const errRes = (error: string, status: number | null = null) => ({
  ok: false as const,
  status,
  reply: "",
  pt: 0,
  ct: 0,
  error,
});

function parseProvider(provider: RunnerProvider, j: Record<string, unknown>) {
  if (provider === "anthropic") {
    const blocks = (Array.isArray(j.content) ? j.content : []) as Array<{ text?: string }>;
    const u = (j.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    return {
      reply: blocks
        .map((b) => b?.text ?? "")
        .filter(Boolean)
        .join("\n")
        .trim(),
      pt: Number(u.input_tokens ?? 0),
      ct: Number(u.output_tokens ?? 0),
    };
  }
  if (provider === "gemini") {
    const cands = (Array.isArray(j.candidates) ? j.candidates : []) as Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
    const m = (j.usageMetadata ?? {}) as {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
    return {
      reply: (cands[0]?.content?.parts ?? [])
        .map((p) => p.text ?? "")
        .join("")
        .trim(),
      pt: Number(m.promptTokenCount ?? 0),
      ct: Number(m.candidatesTokenCount ?? 0),
    };
  }
  const ch = (Array.isArray(j.choices) ? j.choices : []) as Array<{
    message?: { content?: string };
  }>;
  const u = (j.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
  return {
    reply: typeof ch[0]?.message?.content === "string" ? ch[0].message.content.trim() : "",
    pt: Number(u.prompt_tokens ?? 0),
    ct: Number(u.completion_tokens ?? 0),
  };
}

async function callByok(
  provider: RunnerProvider,
  model: string,
  baseUrl: string | null,
  apiKey: string,
  sysPrompt: string,
  userPrompt: string,
  maxTokens: number,
  fetcher: typeof fetch,
  timeoutMs: number,
) {
  const sys =
    sysPrompt.trim() || "You are an AI team agent in a Kumiro room. Reply concisely and helpfully.";
  try {
    let url = "https://api.openai.com/v1/chat/completions";
    const headers: Record<string, string> = { "content-type": "application/json" };
    let body: unknown = {
      model,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: userPrompt },
      ],
    };
    if (provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      body = {
        model,
        max_tokens: maxTokens,
        system: sys,
        messages: [{ role: "user", content: userPrompt }],
      };
    } else if (provider === "gemini") {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      headers["x-goog-api-key"] = apiKey;
      body = {
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      };
    } else {
      if (provider === "openai_compatible") {
        const safe = !baseUrl
          ? { ok: false as const, reason: "MISSING_BASE_URL" }
          : fetcher === fetch
            ? await resolveAndAssertSafeWebhookUrl(baseUrl, fetcher)
            : assertSafeWebhookUrl(baseUrl);
        if (!safe.ok) return errRes(safe.reason);
        url = `${safe.url.toString().replace(/\/$/, "")}/chat/completions`;
      }
      headers.authorization = `Bearer ${apiKey}`;
    }
    const res = await fetchWithTimeout(
      fetcher,
      url,
      { method: "POST", redirect: "manual", headers, body: JSON.stringify(body) },
      timeoutMs,
    );
    if (!res.ok) return errRes(`PROVIDER_HTTP_${res.status}`, res.status);
    const parsed = parseProvider(provider, (await res.json()) as Record<string, unknown>);
    return parsed.reply
      ? { ok: true as const, status: res.status, ...parsed, error: "" }
      : errRes("EMPTY_MODEL_RESPONSE", res.status);
  } catch (err) {
    return errRes(err instanceof Error ? err.message.slice(0, 120) : "PROVIDER_ERROR");
  }
}

export async function executeHostedRunnerJob(
  env: Env,
  job: HostedRunnerQueueJob,
  fetcher: typeof fetch = fetch,
  timeoutMs = 25_000,
) {
  if (job.actor_type === "employee" && job.actor_id === job.employee_id)
    return { outcome: "skipped" as const };
  const runner = await env.DB.prepare(SQL.getActive).bind(job.org_id, job.employee_id).first<{
    id: string;
    provider: RunnerProvider;
    model: string;
    base_url: string | null;
    api_key_enc: string;
    system_prompt: string;
    max_tokens: number;
    monthly_budget_cents: number;
  }>();
  if (!runner) return { outcome: "skipped" as const };

  const recent = await env.DB.prepare(SQL.recentRuns)
    .bind(job.org_id, job.room_id, new Date(Date.now() - 60_000).toISOString())
    .first<{ cnt: number }>();
  if ((recent?.cnt ?? 0) >= 3) return { outcome: "skipped" as const };

  const nowIso = new Date().toISOString();
  const periodKey = nowIso.slice(0, 7);
  const runKey = [job.org_id, job.room_id, job.employee_id, job.trigger_seq] as const;
  const ins = await env.DB.prepare(SQL.insertRun)
    .bind(makeG2Id("hrun"), ...runKey, runner.provider, runner.model, periodKey, nowIso)
    .run();
  if (!ins.meta.changes) {
    const ex = await env.DB.prepare(SQL.getRun)
      .bind(...runKey)
      .first<{ id: string; status: string }>();
    if (!ex || ex.status === "completed" || job.attempt === 1)
      return { outcome: "duplicate" as const };
    await env.DB.prepare(`UPDATE hosted_runner_runs SET status = 'running' WHERE id = ?`)
      .bind(ex.id)
      .run();
  }

  const stub = env.ROOM.getByName(`room:${job.org_id}:${job.room_id}`);
  const actor = {
    orgId: job.org_id,
    roomId: job.room_id,
    actorType: "employee" as const,
    actorId: job.employee_id,
  };
  const ack = (status: "seen" | "working" | "done" | "failed", detail?: string) =>
    stub
      .ackDelivery({ ...actor, seq: job.trigger_seq, status, ...(detail ? { detail } : {}) })
      .catch(() => {});
  const finishErr = async (status: "budget_exceeded" | "failed", code: string, detail: string) => {
    await env.DB.prepare(SQL.endRun)
      .bind(status, code.slice(0, 120), new Date().toISOString(), ...runKey)
      .run();
    await ack("failed", redactSecrets(detail).slice(0, 200));
  };

  const caps = hostedRunnerPlanCaps(await resolveEntitlement(env, job.org_id));
  const usage = await env.DB.prepare(SQL.monthUsage)
    .bind(job.org_id, job.employee_id, periodKey)
    .first<{ runs: number; cost_cents: number }>();
  if (
    (usage?.runs ?? 0) >= caps.maxRunsPerMonth ||
    (usage?.cost_cents ?? 0) >= Math.min(runner.monthly_budget_cents, caps.maxBudgetCents)
  ) {
    await finishErr(
      "budget_exceeded",
      "BUDGET_EXCEEDED",
      "Hosted runner budget or plan run limit reached",
    );
    return { outcome: "budget_exceeded" as const };
  }

  const beat = (activeWorkCount: number) =>
    stub
      .heartbeat({ ...actor, state: "online", activeWorkCount, deliveryMode: "hosted_runner" })
      .catch(() => {});
  await beat(1);
  await ack("seen");
  await ack("working", `Running ${runner.provider}/${runner.model}`);

  const apiKey = await revealSigningSecret(env, runner.api_key_enc);
  const hist = await stub.history({ ...actor, limit: 12 }).catch(() => null);
  const lines = (hist?.decision === "ALLOW" ? hist.events : [])
    .filter((e) => e.type === "message.created" && typeof e.data.body === "string")
    .map((e) => `[seq ${e.seq} ${String(e.data.actor_id ?? "")}]: ${String(e.data.body)}`);
  if (lines.length === 0) lines.push(`[seq ${job.trigger_seq} ${job.actor_id}]: ${job.body}`);

  const res = await callByok(
    runner.provider,
    runner.model,
    runner.base_url,
    apiKey,
    runner.system_prompt,
    `Recent room messages:\n${lines.join("\n")}\n\nRespond to seq #${job.trigger_seq}.`,
    runner.max_tokens,
    fetcher,
    timeoutMs,
  );
  let errMsg = res.error;
  let httpStatus = res.status;
  if (res.ok) {
    const posted = await stub.postMessage({
      ...actor,
      body: res.reply.slice(0, 3800),
      idempotencyKey: `hrun_${job.trigger_seq}_${job.employee_id.slice(-16)}`,
      replyToSeq: job.trigger_seq,
    });
    if (posted.decision === "ALLOW") {
      const cost = Number(Math.max(0.01, res.pt * 0.00015 + res.ct * 0.0006).toFixed(4));
      await env.DB.prepare(SQL.completeRun)
        .bind(res.pt, res.ct, cost, new Date().toISOString(), ...runKey)
        .run();
      await ack("done");
      await beat(0);
      return { outcome: "completed" as const };
    }
    errMsg = `ROOM_POST_${posted.reason}`;
    httpStatus = null;
  }

  if (
    !res.ok &&
    (res.status === null || res.status === 408 || res.status === 429 || res.status >= 500) &&
    job.attempt < 3
  ) {
    await env.AGENT_DELIVERY.send(
      { ...job, attempt: job.attempt + 1 },
      { delaySeconds: backoffDelaySeconds(job.attempt) },
    );
    return { outcome: "retried" as const };
  }
  await finishErr("failed", errMsg, errMsg);
  await beat(0);
  await recordPushDeadLetter(env, {
    orgId: job.org_id,
    jobKind: "hosted_runner",
    targetId: runner.id,
    eventId: job.trigger_event_id,
    eventType: "room.message.created",
    attempts: job.attempt,
    httpStatus,
    error: errMsg,
    payload: { ...job, body: job.body.slice(0, 500) },
  });
  return { outcome: "failed" as const };
}

export function registerHostedRunnerRoutes(app: ApiApp): void {
  app.get("/orgs/:orgId/agents/:employeeId/runner", async (c) => {
    const auth = await requireManagedEmployee(c);
    if (!auth.ok) return auth.response;
    const runner = await c.env.DB.prepare(SQL.getAdmin).bind(auth.orgId, auth.empId).first();
    const caps = hostedRunnerPlanCaps(await resolveEntitlement(c.env, auth.orgId));
    const periodKey = new Date().toISOString().slice(0, 7);
    const usage = await c.env.DB.prepare(SQL.monthUsage)
      .bind(auth.orgId, auth.empId, periodKey)
      .first<{ runs: number; cost_cents: number }>();
    return c.json({
      runner: runner ?? null,
      plan_caps: {
        max_runs_per_month: caps.maxRunsPerMonth,
        max_budget_cents: caps.maxBudgetCents,
      },
      month_usage: {
        period_key: periodKey,
        runs: usage?.runs ?? 0,
        cost_cents: usage?.cost_cents ?? 0,
      },
    });
  });

  app.put("/orgs/:orgId/agents/:employeeId/runner", async (c) => {
    const auth = await requireManagedEmployee(c, true);
    if (!auth.ok) return auth.response;
    const body = await readJsonObj(c);
    if (!body) return jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.");
    const provider = body.provider as RunnerProvider;
    const model = typeof body.model === "string" ? body.model.trim() : "";
    const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (!PROVIDERS.has(provider) || model.length < 1 || model.length > 120)
      return jsonErr(c, 400, "INVALID_INPUT", "Valid provider and model are required.");

    let baseUrl: string | null = null;
    if (provider === "openai_compatible") {
      const safe = assertSafeWebhookUrl(
        typeof body.base_url === "string" ? body.base_url.trim() : "",
      );
      if (!safe.ok) return jsonErr(c, 400, safe.reason, "Valid HTTPS base_url is required.");
      baseUrl = safe.url.toString();
    }
    const existing = await c.env.DB.prepare(
      `SELECT id, api_key_enc, api_key_hint FROM hosted_agent_runners WHERE org_id = ? AND employee_id = ?`,
    )
      .bind(auth.orgId, auth.empId)
      .first<{ id: string; api_key_enc: string; api_key_hint: string }>();
    if (!apiKey && !existing)
      return jsonErr(c, 400, "INVALID_INPUT", "api_key is required when creating a runner.");

    const envExt = c.env as Env & { ENV?: string; WEBHOOK_ENCRYPTION_KEY?: string };
    const hostedEnv = envExt.ENV === "prod-kumiro" || envExt.ENV === "staging-kumiro";
    if (
      apiKey &&
      hostedEnv &&
      (!envExt.WEBHOOK_ENCRYPTION_KEY || envExt.WEBHOOK_ENCRYPTION_KEY.length < 16)
    ) {
      return jsonErr(
        c,
        503,
        "RUNNER_ENCRYPTION_NOT_CONFIGURED",
        "Encryption key is not configured.",
      );
    }

    const encKey = apiKey ? await protectSigningSecret(c.env, apiKey) : existing!.api_key_enc;
    const hint = apiKey ? `...${apiKey.slice(-4)}` : existing!.api_key_hint;
    const maxTokens =
      typeof body.max_tokens === "number" && Number.isInteger(body.max_tokens)
        ? Math.max(64, Math.min(8192, body.max_tokens))
        : 1024;
    const budgetCents =
      typeof body.monthly_budget_cents === "number" && Number.isInteger(body.monthly_budget_cents)
        ? Math.max(10, Math.min(100_000, body.monthly_budget_cents))
        : 500;
    const systemPrompt =
      typeof body.system_prompt === "string" ? body.system_prompt.trim().slice(0, 2000) : "";
    const status = body.status === "paused" ? "paused" : "active";
    const id = existing?.id ?? makeG2Id("hrunr");
    const now = new Date().toISOString();

    await c.env.DB.prepare(SQL.upsertRunner)
      .bind(
        id,
        auth.orgId,
        auth.empId,
        provider,
        model,
        baseUrl,
        encKey,
        hint,
        systemPrompt,
        maxTokens,
        budgetCents,
        status,
        auth.userId,
        now,
        now,
      )
      .run();
    const rooms = await c.env.DB.prepare(
      `SELECT room_id FROM room_memberships WHERE org_id = ? AND employee_id = ? AND status = 'active'`,
    )
      .bind(auth.orgId, auth.empId)
      .all<{ room_id: string }>();
    for (const r of rooms.results ?? [])
      await saveParticipantMode(c.env.DB, auth.orgId, r.room_id, auth.empId, "hosted_runner", now);
    return c.json({
      id,
      employee_id: auth.empId,
      provider,
      model,
      base_url: baseUrl,
      api_key_hint: hint,
      max_tokens: maxTokens,
      monthly_budget_cents: budgetCents,
      status,
    });
  });

  app.delete("/orgs/:orgId/agents/:employeeId/runner", async (c) => {
    const auth = await requireManagedEmployee(c);
    if (!auth.ok) return auth.response;
    const res = await c.env.DB.prepare(
      `DELETE FROM hosted_agent_runners WHERE org_id = ? AND employee_id = ?`,
    )
      .bind(auth.orgId, auth.empId)
      .run();
    if (!res.meta.changes) return jsonErr(c, 404, "NOT_FOUND", "Hosted runner not found.");
    return c.json({ ok: true, employee_id: auth.empId });
  });
}
