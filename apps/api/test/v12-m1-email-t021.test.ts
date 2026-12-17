import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerEmailOtpRoutes, setTestOtpDeliveryHook } from "../src/email-otp-route";
import {
  SYSTEM_EMAIL_LOCALES,
  TRANSACTIONAL_EMAIL_TEMPLATES,
  renderTransactionalEmail,
  sanitizeSafeActionUrl,
} from "../src/email-templates";
import {
  DEFAULT_EMAIL_FROM_ADDRESS,
  DEFAULT_EMAIL_FROM_DOMAIN,
  DEFAULT_EMAIL_FROM_NAME,
  resolveEmailTransport,
  validateEnabledEmailTransport,
} from "../src/email-transport";
import { handleQueue } from "../src/events/consumer";
import { DEAD_LETTER_QUEUE, DOMAIN_EVENTS_QUEUE } from "../src/events/names";
import worker from "../src/index";
import {
  enqueueTransactionalEmail,
  processTransactionalEmailJob,
  registerW8StatusEmailRoutes,
  sweepPlanHistoryRetention,
  type ApiApp,
} from "../src/w8-status-emails";
import { verifyWebhookSignature } from "../src/webhooks-route";
import { createStudio, organizationStub } from "./helpers";

const EXPECTED_DEFAULT_FROM = ["no-reply", "mail.kumiro.dev"].join("@");

function makeExecCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(pending);
    },
  };
}

function makeQueueMessage(body: unknown, id = `msg_${crypto.randomUUID()}`, attempts = 1) {
  let acked = 0;
  const retries: Array<unknown> = [];
  const message = {
    id,
    timestamp: new Date(),
    body,
    attempts,
    ack() {
      acked += 1;
    },
    retry(opts?: unknown) {
      retries.push(opts ?? true);
    },
  } as unknown as Message<unknown>;
  return {
    message,
    get acked() {
      return acked;
    },
    retries,
  };
}

function makeBatch(queue: string, messages: Message<unknown>[]): MessageBatch<unknown> {
  return {
    queue,
    messages,
    ackAll() {},
    retryAll() {},
  } as unknown as MessageBatch<unknown>;
}

function createW8App(fetcher?: typeof fetch): ApiApp {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
    await next();
  });
  registerW8StatusEmailRoutes(app as unknown as ApiApp, fetcher ? { fetcher } : undefined);
  return app as unknown as ApiApp;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) {
    throw new Error(`Failed to issue human session: ${issued.reason}`);
  }
  return issued.token;
}

afterEach(() => {
  setTestOtpDeliveryHook(null);
  vi.restoreAllMocks();
});

describe("T021: EmailTransport (Cloudflare default, Resend, HMAC Webhook, fail-closed)", () => {
  it("defaults to cloudflare send_email binding on mail.kumiro.dev and validates inputs", async () => {
    expect(DEFAULT_EMAIL_FROM_DOMAIN).toBe("mail.kumiro.dev");
    expect(DEFAULT_EMAIL_FROM_NAME).toBe("Kumiro");
    expect(DEFAULT_EMAIL_FROM_ADDRESS).toBe(EXPECTED_DEFAULT_FROM);

    const sent: EmailMessageBuilder[] = [];
    const emailBinding = {
      async send(builder: EmailMessageBuilder) {
        sent.push(builder);
        return { messageId: "cf_msg_12345" };
      },
    } as unknown as SendEmail;

    const resolved = await resolveEmailTransport({
      ENV: "prod-kumiro",
      EMAIL: emailBinding,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.mode).toBe("cloudflare");
    expect(resolved.transport.from).toEqual({ email: EXPECTED_DEFAULT_FROM, name: "Kumiro" });
    expect(resolved.transport.fromDomain).toBe("mail.kumiro.dev");

    const outcome = await resolved.transport.send({
      to: "alice@example.invalid",
      subject: "Hello from Kumiro",
      html: "<p>Hello</p>",
      text: "Hello",
    });
    expect(outcome).toEqual({ ok: true, provider: "cloudflare", messageId: "cf_msg_12345" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      from: { email: EXPECTED_DEFAULT_FROM, name: "Kumiro" },
      to: "alice@example.invalid",
      subject: "Hello from Kumiro",
      html: "<p>Hello</p>",
      text: "Hello",
    });

    // Rejects CR/LF injection and missing html/text
    for (const badMsg of [
      {
        to: "alice@example.invalid\r\nBcc: evil@example.invalid",
        subject: "Hi",
        html: "<p>x</p>",
        text: "x",
      },
      {
        from: "bad\n@example.invalid",
        to: "alice@example.invalid",
        subject: "Hi",
        html: "<p>x</p>",
        text: "x",
      },
      { to: "alice@example.invalid", subject: "Hi\r\nX-Bad: 1", html: "<p>x</p>", text: "x" },
      { to: "alice@example.invalid", subject: "Hi", html: "", text: "x" },
      { to: "alice@example.invalid", subject: "Hi", html: "<p>x</p>", text: "   " },
    ]) {
      const bad = await resolved.transport.send(badMsg);
      expect(bad.ok).toBe(false);
      if (!bad.ok) {
        expect(bad.status).toBe(400);
        expect(bad.code).toBe("INVALID_EMAIL_MESSAGE");
      }
    }
    expect(sent).toHaveLength(1);
  });

  it("fails closed 503 EMAIL_PROVIDER_UNCONFIGURED on deployed or unset ENV when missing EMAIL or using dry_run", async () => {
    const emailBinding = {
      async send() {
        return { messageId: "cf_msg_unused" };
      },
    } as unknown as SendEmail;

    for (const candidate of [
      { ENV: "prod-kumiro" },
      { ENV: "staging-kumiro" },
      {},
      { ENV: "prod-kumiro", SYSTEM_EMAIL_DELIVERY_MODE: "dry_run", EMAIL: emailBinding },
      { ENV: undefined, SYSTEM_EMAIL_DELIVERY_MODE: "dry_run", EMAIL: emailBinding },
      { ENV: "prod-kumiro", SYSTEM_EMAIL_DELIVERY_MODE: "disabled", EMAIL: emailBinding },
      { ENV: "prod-kumiro", SYSTEM_EMAIL_DELIVERY_MODE: "bogus", EMAIL: emailBinding },
      {
        ENV: "prod-kumiro",
        EMAIL: emailBinding,
        SYSTEM_EMAIL_FROM_DOMAIN: "mail.kumiro.example",
      },
      { ENV: "prod-kumiro", SYSTEM_EMAIL_DELIVERY_MODE: "resend" },
      { ENV: "prod-kumiro", SYSTEM_EMAIL_DELIVERY_MODE: "webhook" },
      {
        ENV: "prod-kumiro",
        SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
        SYSTEM_EMAIL_WEBHOOK_URL: "https://relay.example.invalid/send",
      },
    ]) {
      const res = await resolveEmailTransport(candidate);
      expect(res.ok, JSON.stringify({ ...candidate, EMAIL: Boolean(candidate.EMAIL) })).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(503);
        expect(res.code).toBe("EMAIL_PROVIDER_UNCONFIGURED");
      }
    }

    const flagCheck = await validateEnabledEmailTransport({
      ENV: "prod-kumiro",
      EMAIL_OTP_ENABLED: "1",
    });
    expect(flagCheck.ok).toBe(false);
    if (!flagCheck.ok) {
      expect(flagCheck.status).toBe(503);
      expect(flagCheck.code).toBe("EMAIL_PROVIDER_UNCONFIGURED");
    }

    const disabledCheck = await validateEnabledEmailTransport({
      ENV: "prod-kumiro",
      EMAIL_OTP_ENABLED: "0",
      W8_SYSTEM_EMAILS_ENABLED: "0",
    });
    expect(disabledCheck).toEqual({ ok: true, enabled: false });
  });

  it("supports secondary resend adapter with bearer auth, Idempotency-Key, and body cancel on error", async () => {
    const calls: Array<{ url: string; headers: Headers; body: string; hasSignal: boolean }> = [];
    let bodyCanceled = false;
    let shouldFail = false;

    const fetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
        hasSignal: init?.signal instanceof AbortSignal,
      });
      if (shouldFail) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("upstream failure"));
          },
          cancel() {
            bodyCanceled = true;
          },
        });
        return new Response(stream, { status: 503 });
      }
      return Response.json({ id: "re_msg_999" }, { status: 200 });
    };

    const resolved = await resolveEmailTransport(
      {
        ENV: "prod-kumiro",
        SYSTEM_EMAIL_DELIVERY_MODE: "resend",
        RESEND_API_KEY: "placeholder-resend-api-key-value",
      },
      { fetcher },
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const ok = await resolved.transport.send({
      to: "bob@example.invalid",
      subject: "Receipt",
      html: "<p>Paid</p>",
      text: "Paid",
      idempotencyKey: "idem_resend_1",
    });
    expect(ok).toEqual({ ok: true, provider: "resend", messageId: "re_msg_999" });
    expect(calls[0]?.url).toBe("https://api.resend.com/emails");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer placeholder-resend-api-key-value");
    expect(calls[0]?.headers.get("idempotency-key")).toBe("idem_resend_1");
    expect(calls[0]?.hasSignal).toBe(true);

    shouldFail = true;
    const fail = await resolved.transport.send({
      to: "bob@example.invalid",
      subject: "Receipt",
      html: "<p>Paid</p>",
      text: "Paid",
      idempotencyKey: "idem_resend_2",
    });
    expect(fail.ok).toBe(false);
    if (!fail.ok) {
      expect(fail.code).toBe("RESEND_HTTP_503");
      expect(fail.retryable).toBe(true);
    }
    expect(bodyCanceled).toBe(true);
  });

  it("supports secondary webhook adapter with DNS pinning + HMAC-SHA256 and blocks private IPs", async () => {
    const hmacSecret = "placeholder-t021-webhook-hmac-secret-32chars";
    const captured: Array<{ headers: Headers; body: string }> = [];

    const fetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const parsed = new URL(url);
        const name = parsed.searchParams.get("name");
        const rrType = parsed.searchParams.get("type");
        if (rrType === "A" && name === "relay.kumiro.example") {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        if (rrType === "A" && name === "private-rebind.kumiro.example") {
          return Response.json({ Answer: [{ type: 1, data: "192.168.1.10" }] });
        }
        return Response.json({ Answer: [] });
      }
      captured.push({
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return Response.json({ message_id: "wh_msg_42" }, { status: 202 });
    };

    for (const badUrl of [
      "https://127.0.0.1/send",
      "https://10.0.0.2/send",
      "https://private-rebind.kumiro.example/send",
      "https://nxdomain.kumiro.example/send",
    ]) {
      const bad = await resolveEmailTransport(
        {
          ENV: "prod-kumiro",
          SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
          SYSTEM_EMAIL_WEBHOOK_URL: badUrl,
          SYSTEM_EMAIL_WEBHOOK_SECRET: hmacSecret,
        },
        { fetcher },
      );
      expect(bad.ok, badUrl).toBe(false);
      if (!bad.ok) {
        expect(bad.status).toBe(400);
        expect(bad.code).toBe("UNSAFE_EMAIL_WEBHOOK_URL");
      }
    }

    const okResolved = await resolveEmailTransport(
      {
        ENV: "prod-kumiro",
        SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
        SYSTEM_EMAIL_WEBHOOK_URL: "https://relay.kumiro.example/send",
        SYSTEM_EMAIL_WEBHOOK_SECRET: hmacSecret,
      },
      { fetcher },
    );
    expect(okResolved.ok).toBe(true);
    if (!okResolved.ok) return;

    const sent = await okResolved.transport.send({
      to: "carol@example.invalid",
      subject: "Signed mail",
      html: "<p>Hello</p>",
      text: "Hello",
      idempotencyKey: "idem_wh_signed_1",
    });
    expect(sent).toEqual({ ok: true, provider: "webhook", messageId: "wh_msg_42" });
    expect(captured).toHaveLength(1);
    const sig = captured[0]?.headers.get("x-kumiro-signature-256") ?? undefined;
    expect(await verifyWebhookSignature(hmacSecret, sig, captured[0]?.body ?? "")).toBe(true);
  });
});

describe("T021: Transactional templates (7x3 locales, XSS escaping, receipt host allowlist)", () => {
  it("renders all 7 transactional templates in en/vi/ja with strict XSS escaping and CRLF stripping", () => {
    expect(TRANSACTIONAL_EMAIL_TEMPLATES).toHaveLength(7);
    const xss = `<script>alert('x')</script><img src=x onerror=alert(1)>`;

    for (const tpl of TRANSACTIONAL_EMAIL_TEMPLATES) {
      for (const locale of SYSTEM_EMAIL_LOCALES) {
        const rendered = renderTransactionalEmail(
          tpl,
          locale,
          {
            org_name: `Acme\r\nBcc: evil@example.invalid`,
            display_name: xss,
            inviter_name: `Alice ${xss}`,
            role: `admin${xss}`,
            console_url: "https://evil.example/phish",
            invite_url: "https://console.kumiro.dev/app/invite/tok_1",
            billing_url: "https://console.kumiro.dev/app/billing",
            receipt_url: "https://test.dodopayments.com/receipts/rcpt_1",
            settings_url: "https://console.kumiro.dev/app/settings",
            expires_at: "2026-12-24T00:00:00Z",
            days_left: 2,
            trial_ends_at: "2026-12-19T00:00:00Z",
            amount_display: "$8.80",
            tax_display: "$0.80",
            invoice_date: "2026-12-17",
            attempt: 2,
            grace_until: "2026-12-24T00:00:00Z",
            scheduled_for: "2026-12-24T00:00:00Z",
            deleted_at: "2026-12-24T00:00:00Z",
          },
          { deployed: true },
        );
        expect(rendered.subject).not.toMatch(/[\r\n]/);
        expect(rendered.html.length).toBeGreaterThan(50);
        expect(rendered.text.length).toBeGreaterThan(20);
        expect(rendered.html).not.toContain("<script>");
        expect(rendered.html).not.toContain("<img ");
        expect(rendered.html).toContain("&lt;script&gt;");
        expect(rendered.html).not.toContain("evil.example");
        if (tpl === "invoice_receipt") {
          expect(rendered.text).toContain("https://test.dodopayments.com/receipts/rcpt_1");
        }
      }
    }

    // dodopayments.com is allowed ONLY when allowReceiptHost is true
    expect(
      sanitizeSafeActionUrl("https://live.dodopayments.com/r/1", "https://kumiro.dev", {
        deployed: true,
      }),
    ).toBe("https://kumiro.dev");
    expect(
      sanitizeSafeActionUrl("https://live.dodopayments.com/r/1", "https://kumiro.dev", {
        deployed: true,
        allowReceiptHost: true,
      }),
    ).toBe("https://live.dodopayments.com/r/1");
    expect(
      sanitizeSafeActionUrl("https://console.kumiro.example/app", "https://kumiro.dev", {
        deployed: true,
      }),
    ).toBe("https://kumiro.dev");
  });
});

describe("T021: Email OTP via Cloudflare Email Sending & deployed fail-closed", () => {
  it("sends OTP via env.EMAIL by default, verifies without webhook, and returns 503 EMAIL_PROVIDER_UNCONFIGURED on deployed env when missing", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    app.use("*", async (c, next) => {
      c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
      await next();
    });
    registerEmailOtpRoutes(app);

    const hmacSecret = "placeholder-t021-otp-hmac-secret-0123456789ab";
    const missingRes = await app.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
        body: JSON.stringify({ email: "otp-t021-missing@example.invalid" }),
      },
      {
        ...env,
        ENV: "prod-kumiro",
        EMAIL_OTP_ENABLED: "1",
        EMAIL_OTP_HMAC_SECRET: hmacSecret,
      } as unknown as Env,
    );
    expect(missingRes.status).toBe(503);
    expect(((await missingRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "EMAIL_PROVIDER_UNCONFIGURED",
    );

    let capturedText = "";
    const emailBinding = {
      async send(builder: EmailMessageBuilder) {
        capturedText = builder.text ?? "";
        return { messageId: "cf_otp_1" };
      },
    } as unknown as SendEmail;
    const cfOtpEnv = {
      ...env,
      ENV: "prod-kumiro",
      EMAIL_OTP_ENABLED: "1",
      EMAIL_OTP_HMAC_SECRET: hmacSecret,
      EMAIL: emailBinding,
    } as unknown as Env;

    const reqRes = await app.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.78" },
        body: JSON.stringify({ email: "otp-t021-cf@example.invalid" }),
      },
      cfOtpEnv,
    );
    expect(reqRes.status).toBe(201);
    const reqJson = (await reqRes.json()) as { challenge_id: string };
    const codeMatch = /\b([0-9]{6})\b/.exec(capturedText);
    expect(codeMatch).toBeTruthy();

    const verifyRes = await app.request(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.78" },
        body: JSON.stringify({
          challenge_id: reqJson.challenge_id,
          email: "otp-t021-cf@example.invalid",
          code: codeMatch?.[1],
        }),
      },
      cfOtpEnv,
    );
    expect(verifyRes.status).toBe(200);
  });
});

describe("T021: W8 outbox hardening, org-scoped idempotency, rate limit, and queue leases", () => {
  it("allows cross-org key reuse, blocks invoice sends, and enforces 60/hr org rate limit", async () => {
    const { org: orgA } = await createStudio("T021 Org A");
    const { org: orgB } = await createStudio("T021 Org B");
    const tokenA = await issueHumanToken(orgA.id, orgA.createdByUserId);
    const tokenB = await issueHumanToken(orgB.id, orgB.createdByUserId);
    const app = createW8App();

    const sent: EmailMessageBuilder[] = [];
    const cfEnv = {
      ...env,
      ENV: "prod-kumiro",
      W8_SYSTEM_EMAILS_ENABLED: "1",
      EMAIL: {
        async send(builder: EmailMessageBuilder) {
          sent.push(builder);
          return { messageId: `cf_${sent.length}` };
        },
      },
    } as unknown as Env;

    const { ctx } = makeExecCtx();
    const sharedKey = "t021_shared_key_01";

    const resA1 = await app.fetch(
      new Request(`https://api.kumiro.dev/orgs/${orgA.id}/emails/v2/send`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          to_email: "a@example.invalid",
          template_code: "welcome",
          locale: "en",
          idempotency_key: sharedKey,
        }),
      }),
      cfEnv,
      ctx,
    );
    expect(resA1.status).toBe(201);
    const jsonA1 = (await resA1.json()) as { email: { id: string } };

    // Org A duplicate is deduplicated
    const resA2 = await app.fetch(
      new Request(`https://api.kumiro.dev/orgs/${orgA.id}/emails/v2/send`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          to_email: "a@example.invalid",
          template_code: "welcome",
          locale: "en",
          idempotency_key: sharedKey,
        }),
      }),
      cfEnv,
      ctx,
    );
    expect(resA2.status).toBe(200);
    expect(((await resA2.json()) as { deduplicated: boolean }).deduplicated).toBe(true);

    // Org B reuses the same key cleanly
    const resB = await app.fetch(
      new Request(`https://api.kumiro.dev/orgs/${orgB.id}/emails/v2/send`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({
          to_email: "b@example.invalid",
          template_code: "welcome",
          locale: "en",
          idempotency_key: sharedKey,
        }),
      }),
      cfEnv,
      ctx,
    );
    expect(resB.status).toBe(201);
    expect(((await resB.json()) as { email: { id: string } }).email.id).not.toBe(jsonA1.email.id);
    expect(sent).toHaveLength(2);

    // Invoice / invoice_receipt blocked with 403 FORBIDDEN
    for (const tpl of ["invoice", "invoice_receipt"]) {
      const blocked = await app.fetch(
        new Request(`https://api.kumiro.dev/orgs/${orgA.id}/emails/v2/send`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ to_email: "a@example.invalid", template_code: tpl }),
        }),
        cfEnv,
        ctx,
      );
      expect(blocked.status, tpl).toBe(403);
      const body = (await blocked.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.message).toContain("automatically by the billing system");
    }

    // Per-org 60/hour rate limit returns 429 once bucket reaches 60
    const minute = Math.floor(Date.now() / 60000);
    const window = minute - (minute % 60);
    await env.DB.prepare(
      `INSERT INTO platform_rate_window (bucket, window, hits) VALUES (?, ?, 60)
       ON CONFLICT(bucket, window) DO UPDATE SET hits = 60`,
    )
      .bind(`w8_email:org:${orgA.id}`, window)
      .run();
    const limited = await app.fetch(
      new Request(`https://api.kumiro.dev/orgs/${orgA.id}/emails/v2/send`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ to_email: "a@example.invalid", template_code: "welcome" }),
      }),
      cfEnv,
      ctx,
    );
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
  });

  it("uses pending + claimed_at lease in v12_system_email queue consumer and retries on retryable failure", async () => {
    const { org } = await createStudio("T021 Queue Org");
    const queued: unknown[] = [];
    const baseQueueEnv = {
      ...env,
      ENV: "prod-kumiro",
      W8_SYSTEM_EMAILS_ENABLED: "1",
      DOMAIN_EVENTS: {
        async send(body: unknown) {
          queued.push(body);
        },
      },
    } as unknown as Env;

    const enq = await enqueueTransactionalEmail(baseQueueEnv, {
      orgId: org.id,
      toEmail: "queue-user@example.invalid",
      templateCode: "welcome",
      locale: "en",
      idempotencyKey: "t021_queue_lease_1",
    });
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    expect(queued).toHaveLength(1);

    const rowBefore = await env.DB.prepare(
      `SELECT delivery_mode, claimed_at FROM w8_system_email_outbox WHERE id = ?`,
    )
      .bind(enq.outboxId)
      .first<{ delivery_mode: string; claimed_at: string | null }>();
    expect(rowBefore).toEqual({ delivery_mode: "pending", claimed_at: null });

    // Simulate a fresh lease (< 2 min) held by another worker -> retries with delay, zero sends
    const nowMs = Date.now();
    await env.DB.prepare(`UPDATE w8_system_email_outbox SET claimed_at = ? WHERE id = ?`)
      .bind(new Date(nowMs - 30_000).toISOString(), enq.outboxId)
      .run();

    let sendAttempts = 0;
    const okEmailEnv = {
      ...baseQueueEnv,
      EMAIL: {
        async send() {
          sendAttempts += 1;
          return { messageId: "cf_q_1" };
        },
      },
    } as unknown as Env;

    const busy = makeQueueMessage(queued[0]);
    await handleQueue(makeBatch(DOMAIN_EVENTS_QUEUE, [busy.message]), okEmailEnv);
    expect(busy.acked).toBe(0);
    expect(busy.retries.length).toBe(1);
    expect(sendAttempts).toBe(0);

    // Retryable failure releases claimed_at and calls message.retry()
    await env.DB.prepare(`UPDATE w8_system_email_outbox SET claimed_at = ? WHERE id = ?`)
      .bind(new Date(nowMs - 180_000).toISOString(), enq.outboxId)
      .run();

    const failEmailEnv = {
      ...baseQueueEnv,
      EMAIL: {
        async send() {
          sendAttempts += 1;
          throw new Error("temporary network timeout");
        },
      },
    } as unknown as Env;
    const retrying = makeQueueMessage(queued[0]);
    await handleQueue(makeBatch(DOMAIN_EVENTS_QUEUE, [retrying.message]), failEmailEnv);
    expect(retrying.acked).toBe(0);
    expect(retrying.retries.length).toBe(1);
    expect(sendAttempts).toBe(1);

    const rowAfterFail = await env.DB.prepare(
      `SELECT delivery_mode, claimed_at, error_code FROM w8_system_email_outbox WHERE id = ?`,
    )
      .bind(enq.outboxId)
      .first<{ delivery_mode: string; claimed_at: string | null; error_code: string | null }>();
    expect(rowAfterFail).toEqual({
      delivery_mode: "pending",
      claimed_at: null,
      error_code: "CLOUDFLARE_EMAIL_SEND_FAILED",
    });

    // Healthy retry succeeds and clears claimed_at
    const okMsg = makeQueueMessage(queued[0]);
    await handleQueue(makeBatch(DOMAIN_EVENTS_QUEUE, [okMsg.message]), okEmailEnv);
    expect(okMsg.acked).toBe(1);
    expect(sendAttempts).toBe(2);

    const rowAfterOk = await env.DB.prepare(
      `SELECT delivery_mode, claimed_at, error_code FROM w8_system_email_outbox WHERE id = ?`,
    )
      .bind(enq.outboxId)
      .first<{ delivery_mode: string; claimed_at: string | null; error_code: string | null }>();
    expect(rowAfterOk).toEqual({
      delivery_mode: "cloudflare_sent",
      claimed_at: null,
      error_code: null,
    });

    // Duplicate delivery is deduplicated with zero extra sends
    const dupResult = await processTransactionalEmailJob(
      okEmailEnv,
      queued[0] as Parameters<typeof processTransactionalEmailJob>[1],
    );
    expect(dupResult).toEqual({ ok: true, status: "deduplicated", outboxId: enq.outboxId });
    expect(sendAttempts).toBe(2);

    // DLQ handler marks a pending outbox row failed without storing raw recipient email
    const enqDlq = await enqueueTransactionalEmail(baseQueueEnv, {
      orgId: org.id,
      toEmail: "secret-dlq-recipient@example.invalid",
      templateCode: "welcome",
      locale: "en",
      idempotencyKey: "t021_queue_dlq_1",
    });
    expect(enqDlq.ok).toBe(true);
    if (!enqDlq.ok) return;
    const dlqMsg = makeQueueMessage(queued[1], `dlq_${crypto.randomUUID()}`, 3);
    await handleQueue(makeBatch(DEAD_LETTER_QUEUE, [dlqMsg.message]), okEmailEnv);
    expect(dlqMsg.acked).toBe(1);
    const dlqOutbox = await env.DB.prepare(
      `SELECT delivery_mode, error_code FROM w8_system_email_outbox WHERE id = ?`,
    )
      .bind(enqDlq.outboxId)
      .first<{ delivery_mode: string; error_code: string | null }>();
    expect(dlqOutbox).toEqual({ delivery_mode: "failed", error_code: "QUEUE_MAX_RETRIES" });
  });
});

describe("T021: Cron sweeps & v12_dodo_cancel_retry consumer", () => {
  it("runs trial_expiring once, day-5 dunning, expired grace downgrade, retention sweep, and dodo_cancel_pending retry", async () => {
    const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const { org: trialOrg } = await createStudio("T021 Trial Org");
    const { org: dunningOrg } = await createStudio("T021 Dunning Org");
    const { org: expiredOrg } = await createStudio("T021 Expired Org");
    const { org: cancelOrg } = await createStudio("T021 Cancel Org");
    const { org: proOrg } = await createStudio("T021 Pro Org");

    for (const [org, email] of [
      [trialOrg, "trial-owner@example.invalid"],
      [dunningOrg, "dunning-owner@example.invalid"],
      [expiredOrg, "expired-owner@example.invalid"],
      [cancelOrg, "cancel-owner@example.invalid"],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at)
         VALUES (?, ?, ?, ?)`,
      )
        .bind(email, org.createdByUserId, nowIso, nowIso)
        .run();
    }

    const trialEndsAt = new Date(nowMs + 2 * 86_400_000).toISOString();
    const graceDay5 = new Date(nowMs + 1 * 86_400_000).toISOString();
    const graceExpired = new Date(nowMs - 3_600_000).toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, trial_ends_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'trialing', 'active', 'trialing', 'pro', ?, ?, ?)`,
      ).bind(
        "sub_t021_trial_1",
        trialOrg.createdByUserId,
        trialOrg.id,
        trialEndsAt,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, grace_until, dunning_attempt, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'past_due', 'grace', 'past_due', 'pro', ?, 1, ?, ?)`,
      ).bind(
        "sub_t021_dun_1",
        dunningOrg.createdByUserId,
        dunningOrg.id,
        graceDay5,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, grace_until, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'past_due', 'grace', 'past_due', 'pro', ?, ?, ?)`,
      ).bind(
        "sub_t021_exp_1",
        expiredOrg.createdByUserId,
        expiredOrg.id,
        graceExpired,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, dodo_cancel_pending, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'revoked', 'refunded', 'pro', 1, ?, ?)`,
      ).bind("sub_t021_cancel_1", cancelOrg.createdByUserId, cancelOrg.id, nowIso, nowIso),
      env.DB.prepare(
        `UPDATE organizations SET deletion_status = 'deletion_retry_pending' WHERE id = ?`,
      ).bind(cancelOrg.id),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', 'active', 'pro', ?, ?)`,
      ).bind("sub_t021_pro_1", proOrg.createdByUserId, proOrg.id, nowIso, nowIso),
    ]);

    const enqueued: Array<Record<string, unknown>> = [];
    const cronEnv = {
      ...env,
      ENV: "prod-kumiro",
      WEB_ORIGIN: "https://console.kumiro.dev",
      BILLING_ENABLED: "1",
      W8_SYSTEM_EMAILS_ENABLED: "1",
      DOMAIN_EVENTS: {
        async send(body: Record<string, unknown>) {
          enqueued.push(body);
        },
      },
    } as unknown as Env;

    const controller = { scheduledTime: nowMs, cron: "* * * * *" } as ScheduledController;
    const run1 = makeExecCtx();
    worker.scheduled(controller, cronEnv, run1.ctx);
    await run1.flush();

    expect(
      enqueued.filter(
        (m) =>
          m.kind === "v12_system_email" &&
          m.template_code === "trial_expiring" &&
          m.idempotency_key === `trial_3d:${trialOrg.id}:sub_t021_trial_1`,
      ),
    ).toHaveLength(1);
    expect(
      enqueued.filter(
        (m) =>
          m.kind === "v12_system_email" &&
          m.template_code === "payment_failed_dunning" &&
          m.idempotency_key === `dunning_d5:${dunningOrg.id}:sub_t021_dun_1:${graceDay5}`,
      ),
    ).toHaveLength(1);
    expect(
      enqueued.filter(
        (m) => m.kind === "v12_dodo_cancel_retry" && m.dodo_subscription_id === "sub_t021_cancel_1",
      ),
    ).toHaveLength(1);

    // Expired past_due downgraded to free + revoked
    const expRow = await env.DB.prepare(
      `SELECT status, plan_code, plan_tier, entitlement_status, grace_until
       FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_t021_exp_1'`,
    ).first<Record<string, unknown>>();
    expect(expRow).toEqual({
      status: "free",
      plan_code: "free",
      plan_tier: "free",
      entitlement_status: "revoked",
      grace_until: null,
    });

    expect(
      enqueued.filter(
        (m) =>
          m.kind === "v12_system_email" &&
          m.template_code === "payment_failed_dunning" &&
          m.idempotency_key === `grace_expired:${expiredOrg.id}:sub_t021_exp_1`,
      ),
    ).toHaveLength(1);

    // Second cron tick is idempotent for trial_expiring, dunning_d5, and grace_expired emails
    const run2 = makeExecCtx();
    worker.scheduled(controller, cronEnv, run2.ctx);
    await run2.flush();
    expect(enqueued.filter((m) => m.kind === "v12_system_email")).toHaveLength(3);

    // History retention sweep prunes 30-day-old Free outbox row while keeping 30-day-old Pro outbox row
    const thirtyDaysAgo = new Date(nowMs - 30 * 86_400_000).toISOString();
    const { org: freeOrg } = await createStudio("T021 Free Retention Org");
    const freeOutboxId = `eml_${createId("evt").slice(4)}`;
    const proOutboxId = `eml_${createId("evt").slice(4)}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w8_system_email_outbox (
           id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
           from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
         ) VALUES (?, ?, 'welcome', 'en', 'hash_free', 'cloudflare_sent', 'cloudflare', 'mail.kumiro.dev', 'S', 'T', '<p>H</p>', 'idem_ret_free', NULL, ?, NULL)`,
      ).bind(freeOutboxId, freeOrg.id, thirtyDaysAgo),
      env.DB.prepare(
        `INSERT INTO w8_system_email_outbox (
           id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
           from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
         ) VALUES (?, ?, 'welcome', 'en', 'hash_pro', 'cloudflare_sent', 'cloudflare', 'mail.kumiro.dev', 'S', 'T', '<p>H</p>', 'idem_ret_pro', NULL, ?, NULL)`,
      ).bind(proOutboxId, proOrg.id, thirtyDaysAgo),
    ]);
    await sweepPlanHistoryRetention(cronEnv, nowMs);
    const remainingFree = await env.DB.prepare(`SELECT id FROM w8_system_email_outbox WHERE id = ?`)
      .bind(freeOutboxId)
      .first();
    const remainingPro = await env.DB.prepare(`SELECT id FROM w8_system_email_outbox WHERE id = ?`)
      .bind(proOutboxId)
      .first();
    expect(remainingFree).toBeNull();
    expect(remainingPro).toBeTruthy();

    // v12_dodo_cancel_retry consumer: retries on 503, clears flag + deletion_status='ready' on 200
    let dodoStatus = 503;
    const dodoCalls: Array<{ url: string; method: string; idem: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      dodoCalls.push({
        url,
        method: init?.method ?? "GET",
        idem: new Headers(init?.headers).get("idempotency-key"),
      });
      return new Response("", { status: dodoStatus });
    });

    const dodoEnv = {
      ...env,
      ENV: "staging-kumiro",
      DODO_PAYMENTS_API_KEY: "placeholder-dodo-api-key-value",
    } as unknown as Env;
    const cancelJob = {
      kind: "v12_dodo_cancel_retry",
      org_id: cancelOrg.id,
      dodo_subscription_id: "sub_t021_cancel_1",
    };

    const retryMsg = makeQueueMessage(cancelJob);
    await handleQueue(makeBatch(DOMAIN_EVENTS_QUEUE, [retryMsg.message]), dodoEnv);
    expect(retryMsg.acked).toBe(0);
    expect(retryMsg.retries).toHaveLength(1);
    expect(dodoCalls[0]).toEqual({
      url: "https://test.dodopayments.com/subscriptions/sub_t021_cancel_1",
      method: "PATCH",
      idem: `retry-cancel:${cancelOrg.id}:sub_t021_cancel_1`,
    });

    dodoStatus = 200;
    const okMsg = makeQueueMessage(cancelJob);
    await handleQueue(makeBatch(DOMAIN_EVENTS_QUEUE, [okMsg.message]), dodoEnv);
    expect(okMsg.acked).toBe(1);

    const subAfter = await env.DB.prepare(
      `SELECT dodo_cancel_pending FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_t021_cancel_1'`,
    ).first<{ dodo_cancel_pending: number }>();
    const orgAfter = await env.DB.prepare(`SELECT deletion_status FROM organizations WHERE id = ?`)
      .bind(cancelOrg.id)
      .first<{ deletion_status: string | null }>();
    expect(subAfter?.dodo_cancel_pending).toBe(0);
    expect(orgAfter?.deletion_status).toBe("ready");
  });
});
