import { describe, expect, it, vi } from "vitest";
import {
  DpopSigner,
  KumiroApiError,
  KumiroClient,
  normalizeDpopHtu,
  type ApiRoomEvent,
  type FetchLike,
} from "../src/v1-sdk";

const BASE_URL = "https://api.kumiro.example";
const TEST_TOKEN = ["kmr_ett", "a".repeat(48)].join("_");
const ORG_ID = "org_0123456789abcdef0123456789abcdef";
const ROOM_ID = "room_0123456789abcdef0123456789abcdef";
const TASK_ID = "task_0123456789abcdef0123456789abcdef";

function decodeBase64Url(segment: string): Uint8Array {
  const padded =
    segment.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function verifyDpopProofLocally(
  proofJwt: string,
  expected: { htm: string; htu: string; accessToken: string },
): Promise<{
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
}> {
  const parts = proofJwt.split(".");
  expect(parts).toHaveLength(3);
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];

  const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(headerSeg))) as Record<
    string,
    unknown
  >;
  const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(payloadSeg))) as Record<
    string,
    unknown
  >;
  const sigBytes = decodeBase64Url(sigSeg);

  expect(header.typ).toBe("dpop+jwt");
  expect(header.alg).toBe("ES256");
  expect(sigBytes.byteLength).toBe(64);

  const jwk = header.jwk as Record<string, unknown>;
  expect(jwk.kty).toBe("EC");
  expect(jwk.crv).toBe("P-256");
  expect("d" in jwk).toBe(false);

  expect(payload.htm).toBe(expected.htm);
  expect(payload.htu).toBe(expected.htu);
  expect(typeof payload.jti).toBe("string");
  expect(typeof payload.iat).toBe("number");

  const expectedAthDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(expected.accessToken),
  );
  const expectedAth = btoa(String.fromCharCode(...new Uint8Array(expectedAthDigest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  expect(payload.ath).toBe(expectedAth);

  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const sigCopy = new Uint8Array(sigBytes.byteLength);
  sigCopy.set(sigBytes);
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    sigCopy,
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
  );
  expect(valid).toBe(true);

  return { header, payload };
}

describe("Kumiro V10 TypeScript SDK", () => {
  it("generates RFC 9449 / RFC 7638 ES256 DPoP proofs and auto-injects fresh proofs per request & retry", async () => {
    const signer = await DpopSigner.generate();
    const jkt = await signer.jkt();
    expect(jkt).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(signer.publicJwk.kty).toBe("EC");
    expect(signer.publicJwk.crv).toBe("P-256");
    expect("d" in signer.publicJwk).toBe(false);

    expect(normalizeDpopHtu("https://api.kumiro.example/v1/rooms?limit=10#frag")).toBe(
      "https://api.kumiro.example/v1/rooms",
    );

    const seenJtis: string[] = [];
    const seenAuths: string[] = [];
    let attempt = 0;

    const mockFetch: FetchLike = async (url, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      const dpop = headers.get("dpop") ?? "";
      seenAuths.push(auth);

      const { payload } = await verifyDpopProofLocally(dpop, {
        htm: (init?.method ?? "GET").toUpperCase(),
        htu: normalizeDpopHtu(url),
        accessToken: TEST_TOKEN,
      });
      seenJtis.push(String(payload.jti));

      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { code: "BUSY", message: "retry" } }), {
          status: 503,
        });
      }
      return Response.json({ ok: true, api_version: "v10", org_id: ORG_ID, scopes: ["room.read"] });
    };

    const client = new KumiroClient({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      dpopSigner: signer,
      authScheme: "DPoP",
      fetch: mockFetch,
      maxRetries: 2,
      retryBaseDelayMs: 0,
      sleep: async () => {},
    });

    const status = await client.getStatus();
    expect(status.ok).toBe(true);
    expect(attempt).toBe(2);
    expect(seenAuths).toEqual([`DPoP ${TEST_TOKEN}`, `DPoP ${TEST_TOKEN}`]);
    expect(seenJtis).toHaveLength(2);
    expect(seenJtis[0]).not.toBe(seenJtis[1]);

    expect(
      () =>
        new KumiroClient({
          baseUrl: BASE_URL,
          token: TEST_TOKEN,
          authScheme: "DPoP",
        }),
    ).toThrow(/dpopSigner/);
  });

  it("[R2-LOW-5] generates non-extractable EC P-256 private keys while keeping public JWK exportable", async () => {
    const generateSpy = vi.spyOn(crypto.subtle, "generateKey");
    try {
      const signer = await DpopSigner.generate();
      expect(generateSpy).toHaveBeenCalledWith({ name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
        "verify",
      ]);

      const privateKey = (signer as unknown as { privateKey: CryptoKey }).privateKey;
      expect(privateKey.extractable).toBe(false);
      await expect(crypto.subtle.exportKey("jwk", privateKey)).rejects.toThrow();
      await expect(crypto.subtle.exportKey("pkcs8", privateKey)).rejects.toThrow();

      // Public JWK, thumbprint, and ES256 proof signing continue to work seamlessly
      expect(signer.publicJwk.kty).toBe("EC");
      expect(signer.publicJwk.crv).toBe("P-256");
      expect("d" in signer.publicJwk).toBe(false);
      expect(await signer.jkt()).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const proof = await signer.signProof({
        htm: "GET",
        htu: `${BASE_URL}/v1/status`,
        accessToken: TEST_TOKEN,
      });
      await verifyDpopProofLocally(proof, {
        htm: "GET",
        htu: `${BASE_URL}/v1/status`,
        accessToken: TEST_TOKEN,
      });
    } finally {
      generateSpy.mockRestore();
    }
  });

  it("supports PUT and PATCH methods with safe idempotency retry semantics", async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    let putAttempts = 0;
    let patchNoIdemAttempts = 0;
    let patchIdemAttempts = 0;

    const client = new KumiroClient({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      maxRetries: 2,
      retryBaseDelayMs: 0,
      sleep: async () => {},
      fetch: async (url, init) => {
        const method = init?.method ?? "GET";
        calls.push({
          method,
          url,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (method === "PUT") {
          putAttempts += 1;
          if (putAttempts === 1) {
            return new Response(JSON.stringify({ error: { code: "BUSY", message: "try again" } }), {
              status: 503,
            });
          }
          return Response.json({ updated: true });
        }
        if (method === "PATCH" && url.endsWith("/no-idem")) {
          patchNoIdemAttempts += 1;
          return new Response(JSON.stringify({ error: { code: "BUSY", message: "down" } }), {
            status: 503,
          });
        }
        if (method === "PATCH" && url.endsWith("/with-idem")) {
          patchIdemAttempts += 1;
          if (patchIdemAttempts === 1) {
            return new Response(JSON.stringify({ error: { code: "BUSY", message: "retry" } }), {
              status: 503,
            });
          }
          return Response.json({ patched: true });
        }
        return Response.json({});
      },
    });

    const putRes = await client.request<{ updated: boolean }>("PUT", `/v1/rooms/${ROOM_ID}/sla`, {
      body: { seen_sla_ms: 15_000 },
    });
    expect(putRes.updated).toBe(true);
    expect(putAttempts).toBe(2);

    await expect(
      client.request("PATCH", `/orgs/${ORG_ID}/policies/no-idem`, {
        body: { enforcement_mode: "ENFORCE" },
      }),
    ).rejects.toMatchObject({ status: 503, code: "BUSY" });
    expect(patchNoIdemAttempts).toBe(1);

    const patchRes = await client.request<{ patched: boolean }>(
      "PATCH",
      `/orgs/${ORG_ID}/policies/with-idem`,
      {
        body: { enforcement_mode: "ENFORCE" },
        idempotencyKey: "patch-idem-1",
      },
    );
    expect(patchRes.patched).toBe(true);
    expect(patchIdemAttempts).toBe(2);
  });

  it("streams chunked SSE frames with Last-Event-Id, DPoP proof, and AbortSignal support", async () => {
    const signer = await DpopSigner.generate();
    const capturedHeaders: Record<string, string> = {};
    let capturedUrl = "";

    const sseChunks = [
      'event: ready\ndata: {"room_id":"room_1","head_seq":10}\n\n: keepalive 123\n\nid: 11\nevent: message.cre',
      'ated\ndata: {"type":"message.created","event_id":"evt_11","seq":11,"data":{"body":"Hello SSE"}}\n\n',
      'id: 12\nevent: agent.activity\ndata: {"type":"agent.activity","event_id":"evt_12","seq":12,"data":{"kind":"thought","summary":"Planning"}}\n\n',
    ];

    const streamFetch: FetchLike = async (url, init) => {
      capturedUrl = url;
      new Headers(init?.headers).forEach((v, k) => {
        capturedHeaders[k] = v;
      });
      await verifyDpopProofLocally(capturedHeaders.dpop ?? "", {
        htm: "GET",
        htu: normalizeDpopHtu(url),
        accessToken: TEST_TOKEN,
      });

      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of sseChunks) {
            controller.enqueue(enc.encode(chunk));
          }
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    };

    const client = new KumiroClient({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      dpopSigner: signer,
      fetch: streamFetch,
    });

    const received: ApiRoomEvent[] = [];
    for await (const ev of client.streamRoomEvents(ROOM_ID, { sinceSeq: 10 })) {
      received.push(ev);
    }

    expect(capturedUrl).toBe(`${BASE_URL}/v1/rooms/${ROOM_ID}/events?since_seq=10`);
    expect(capturedHeaders["last-event-id"]).toBe("10");
    expect(capturedHeaders.accept).toBe("text/event-stream");
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      type: "message.created",
      event_id: "evt_11",
      seq: 11,
      data: { body: "Hello SSE" },
    });
    expect(received[1]).toMatchObject({
      type: "agent.activity",
      event_id: "evt_12",
      seq: 12,
      data: { kind: "thought", summary: "Planning" },
    });

    // AbortSignal stops iteration early
    const ac = new AbortController();
    const abortedEvents: ApiRoomEvent[] = [];
    for await (const ev of client.streamRoomEvents(ROOM_ID, { sinceSeq: 10, signal: ac.signal })) {
      abortedEvents.push(ev);
      ac.abort();
    }
    expect(abortedEvents).toHaveLength(1);
  });

  it("covers all 28 V7/V9/V10 SDK methods with exact routes, payloads, and ACP JSON-RPC unwrapping", async () => {
    const signer = await DpopSigner.generate();
    const expectedJkt = await signer.jkt();
    const calls: Array<{ method: string; path: string; body?: unknown; headers: Headers }> = [];

    const mockFetch: FetchLike = async (url, init) => {
      const parsed = new URL(url);
      const pathWithQuery = `${parsed.pathname}${parsed.search}`;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? "GET", path: pathWithQuery, body, headers });

      if (pathWithQuery.endsWith("/activity")) {
        return Response.json({
          ok: true,
          activity_id: "act_1",
          kind: "thought",
          status: "running",
        });
      }
      if (pathWithQuery.endsWith("/elicitations") && init?.method === "POST") {
        return Response.json(
          {
            elicitation_id: "elc_1",
            elicitation: {
              id: "elc_1",
              elicitation_id: "elc_1",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              employee_id: "emp_1",
              task_id: null,
              question: "Deploy?",
              options: [{ id: "yes", label: "Yes" }],
              allow_free_text: true,
              status: "pending",
              request_seq: 1,
              response_seq: null,
              selected_option_id: null,
              response_text: null,
              responded_by_user_id: null,
              created_at: "2026-12-16T00:00:00Z",
              responded_at: null,
              expires_at: "2026-12-16T01:00:00Z",
            },
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.endsWith("/elicitations") && init?.method === "GET") {
        return Response.json({
          elicitations: [
            {
              id: "elc_1",
              elicitation_id: "elc_1",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              employee_id: "emp_1",
              task_id: null,
              question: "Deploy?",
              options: [{ id: "yes", label: "Yes" }],
              allow_free_text: true,
              status: "answered",
              request_seq: 1,
              response_seq: 2,
              selected_option_id: "yes",
              response_text: "Ship it",
              responded_by_user_id: "usr_1",
              created_at: "2026-12-16T00:00:00Z",
              responded_at: "2026-12-16T00:05:00Z",
              expires_at: "2026-12-16T01:00:00Z",
            },
          ],
        });
      }
      if (pathWithQuery.endsWith("/worktrees") && init?.method === "POST") {
        return Response.json(
          {
            worktree: {
              id: "wkt_1",
              status: "completed",
              exit_code: 0,
              verified_receipt_sha256: "f".repeat(64),
              sandbox_verified: true,
            },
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.endsWith("/worktrees/wkt_1/logs")) {
        return Response.json({
          worktree_id: "wkt_1",
          status: "completed",
          exit_code: 0,
          network_policy: "isolated_no_internet",
          adapter: "cloudflare_container",
          stdout_log: "all tests passed",
          verified_receipt_sha256: "f".repeat(64),
          sandbox_verified: true,
          created_at: "2026-12-16T00:00:00Z",
        });
      }
      if (pathWithQuery.endsWith("/ephemeral-token")) {
        return Response.json(
          {
            id: "ett_1",
            token: TEST_TOKEN,
            dpop_jkt: (body?.dpop_jkt as string) ?? "",
            scopes: ["room.read"],
            expires_at: "2026-12-16T00:05:00Z",
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.endsWith("/evals/run")) {
        return Response.json({
          eval: {
            id: "evl_1",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            suite_id: "suite_1",
            rubric_name: "Zero Trust Gate",
            score: 96,
            threshold: 85,
            passed: true,
            judge_model: "deterministic",
            target_ref: "pr#42",
            evaluated_at: "2026-12-16T00:00:00Z",
            rationale: "Passed all checks",
            details: {},
          },
          passed: true,
        });
      }
      if (pathWithQuery.endsWith("/traces/spans")) {
        return Response.json({ trace_id: "trace_12345678", ingested: 1 }, { status: 201 });
      }
      if (pathWithQuery.endsWith("/traces/trace_12345678/flamegraph")) {
        return Response.json({
          trace_id: "trace_12345678",
          room_id: ROOM_ID,
          total_duration_ms: 420,
          total_input_tokens: 100,
          total_output_tokens: 50,
          total_cost_microcents: 25_000,
          spans: [],
        });
      }
      if (pathWithQuery.endsWith("/finops/route")) {
        return Response.json({
          requested_model: "claude-opus-4-6",
          routed_model: "claude-sonnet-4-6",
          downgraded: true,
        });
      }
      if (pathWithQuery.endsWith("/finops/summary")) {
        return Response.json({ org_id: ORG_ID, total_spent_microcents: 120_000 });
      }
      if (pathWithQuery.endsWith("/policies/simulate")) {
        return Response.json({ evaluated_events: 100, would_forbid: 2, would_escalate_hitl: 1 });
      }
      if (pathWithQuery.includes("/memory/search")) {
        return Response.json({ notes: [{ id: "mem_1", body: "ADR-1" }], count: 1 });
      }
      if (pathWithQuery.endsWith("/replays") && init?.method === "POST") {
        return Response.json({ replay: { id: "rpl_1", slug: "ship-v10" } }, { status: 201 });
      }
      if (pathWithQuery.endsWith("/v1/public/replays/ship-v10")) {
        return Response.json({ replay: { id: "rpl_1", slug: "ship-v10" }, steps: [] });
      }
      if (pathWithQuery.endsWith("/replays/ship-v10/fork")) {
        return Response.json({ room_id: "room_forked" }, { status: 201 });
      }
      if (pathWithQuery.endsWith("/mcp/routers")) {
        return Response.json({ routers: [{ id: "rtr_1", name: "Linear" }] });
      }
      if (pathWithQuery.endsWith("/mcp/routers/rtr_1/invoke")) {
        return Response.json({ ok: true, result: { issues: [] } });
      }
      if (pathWithQuery.endsWith("/acp")) {
        if (body?.method === "session/new") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { sessionId: "acp_sess_1", room_id: ROOM_ID, mode: "code", head_seq: 3 },
          });
        }
        if (body?.method === "session/prompt") {
          const params = body.params as Record<string, unknown>;
          if (params.text === "TRIGGER_RPC_ERR") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32602, message: "Invalid prompt" },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { sessionId: "acp_sess_1", room_id: ROOM_ID, seq: 4, event_id: "evt_4" },
          });
        }
      }
      if (pathWithQuery.endsWith("/swarms") && init?.method === "POST") {
        return Response.json(
          {
            swarm: {
              id: "swm_1",
              room_id: ROOM_ID,
              goal: "Ship V10",
              topology: "tournament",
              status: "running",
            },
            branches: [{ id: "br_1", branch_key: "a", title: "A", lease_globs: ["src/a/**"] }],
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.endsWith("/swarms") && init?.method === "GET") {
        return Response.json({
          swarms: [
            {
              id: "swm_1",
              room_id: ROOM_ID,
              goal: "Ship V10",
              topology: "tournament",
              status: "running",
            },
          ],
        });
      }
      if (pathWithQuery.endsWith("/swarms/swm_1/advance")) {
        return Response.json({
          swarm: {
            id: "swm_1",
            room_id: ROOM_ID,
            goal: "Ship V10",
            topology: "tournament",
            status: "completed",
          },
          branches: [],
        });
      }
      if (pathWithQuery.endsWith("/checkpoints")) {
        return Response.json(
          {
            checkpoint: {
              id: "chk_1",
              room_id: ROOM_ID,
              label: "pre-migration",
              at_seq: 10,
              events_merkle_root: "a".repeat(64),
              tasks_count: 2,
              memory_count: 3,
              artifacts_count: 1,
              created_at: "2026-12-16T00:00:00Z",
            },
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.endsWith("/checkpoints/chk_1/branch")) {
        return Response.json(
          {
            branch: { id: "rbr_1", name: "spec-v2", branch_mode: "speculative" },
            branch_room_id: "room_branch_1",
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.includes("/kg/query")) {
        return Response.json({ nodes: [{ id: "kgn_1" }], edges: [], conflicts: [] });
      }
      if (pathWithQuery.endsWith("/compliance/evidence-bundles")) {
        return Response.json(
          {
            bundle: { id: "ceb_1", framework: "eu_ai_act" },
            payload_json: { merkle_root: "b".repeat(64) },
            markdown_report: "# Compliance Report",
          },
          { status: 201 },
        );
      }
      if (pathWithQuery.endsWith("/watchdog/scan")) {
        return Response.json({
          resilience_score: 98,
          dry_run: true,
          findings: [],
          incidents_created: [],
        });
      }

      return Response.json(
        { error: { code: "NOT_FOUND", message: pathWithQuery } },
        { status: 404 },
      );
    };

    const client = new KumiroClient({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      dpopSigner: signer,
      fetch: mockFetch,
      retryBaseDelayMs: 0,
    });

    expect(
      (await client.emitActivity(ORG_ID, ROOM_ID, { kind: "thought", summary: "Analyzing" }))
        .activity_id,
    ).toBe("act_1");
    expect(
      (
        await client.requestInput(ORG_ID, ROOM_ID, {
          question: "Deploy?",
          options: [{ id: "yes", label: "Yes" }],
        })
      ).elicitation_id,
    ).toBe("elc_1");
    expect((await client.getElicitation(ORG_ID, ROOM_ID, "elc_1"))?.status).toBe("answered");
    expect(await client.getElicitation(ORG_ID, ROOM_ID, "elc_missing")).toBeNull();
    expect(
      (
        await client.execWorktree(ORG_ID, ROOM_ID, {
          repo_slug: "acme/app",
          branch_name: "feat/v10",
          command: "pnpm test",
        })
      ).worktree.id,
    ).toBe("wkt_1");
    expect((await client.getWorktreeLogs(ORG_ID, ROOM_ID, "wkt_1")).sandbox_verified).toBe(true);

    // Auto-fills dpop_jkt from signer when omitted
    const exchanged = await client.exchangeTaskToken(ORG_ID, ROOM_ID, TASK_ID, {
      scopes: ["room.read"],
      ttl_seconds: 300,
    });
    expect(exchanged.dpop_jkt).toBe(expectedJkt);

    expect(
      (await client.runEval(ORG_ID, ROOM_ID, { target_ref: "pr#42", candidate: { content: "ok" } }))
        .eval.score,
    ).toBe(96);
    expect(
      (
        await client.emitTraceSpans(ORG_ID, ROOM_ID, {
          trace_id: "trace_12345678",
          traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          spans: [{ span_id: "sp_1", name: "plan", duration_ms: 120 }],
        })
      ).ingested,
    ).toBe(1);
    expect(
      (await client.getTraceFlamegraph(ORG_ID, ROOM_ID, "trace_12345678")).total_duration_ms,
    ).toBe(420);
    expect(
      (await client.routeModel(ORG_ID, { room_id: ROOM_ID, requested_model: "claude-opus-4-6" }))
        .routed_model,
    ).toBe("claude-sonnet-4-6");
    expect((await client.getFinOpsSummary(ORG_ID)).total_spent_microcents).toBe(120_000);
    expect((await client.simulatePolicy(ORG_ID, { max_events: 100 })).would_forbid).toBe(2);
    expect(
      (await client.searchMemory(ORG_ID, ROOM_ID, { q: "ADR", kind: "decision", limit: 10 })).count,
    ).toBe(1);
    expect(
      (await client.createReplay(ORG_ID, ROOM_ID, { title: "Ship V10" })).replay,
    ).toMatchObject({ slug: "ship-v10" });
    expect((await client.getPublicReplay("ship-v10")).replay).toMatchObject({ id: "rpl_1" });
    expect((await client.forkReplay(ORG_ID, "ship-v10", { room_name: "Fork" })).room_id).toBe(
      "room_forked",
    );
    expect((await client.listMcpRouters(ORG_ID)).routers).toHaveLength(1);
    expect((await client.listMcpRouters(ORG_ID, ROOM_ID)).routers).toHaveLength(1);
    expect(
      (await client.invokeMcpRouter(ORG_ID, "rtr_1", { tool_name: "list_issues" }, ROOM_ID)).ok,
    ).toBe(true);
    expect(
      (await client.createAcpSession(ORG_ID, { room_id: ROOM_ID, mode: "code" })).sessionId,
    ).toBe("acp_sess_1");
    expect(
      (
        await client.sendAcpPrompt(ORG_ID, {
          room_id: ROOM_ID,
          sessionId: "acp_sess_1",
          text: "Hello ACP",
        })
      ).seq,
    ).toBe(4);
    await expect(
      client.sendAcpPrompt(ORG_ID, { room_id: ROOM_ID, text: "TRIGGER_RPC_ERR" }),
    ).rejects.toBeInstanceOf(KumiroApiError);

    expect(
      (
        await client.createSwarm(ORG_ID, ROOM_ID, {
          goal: "Ship V10",
          topology: "tournament",
          branches: [{ branch_key: "a", title: "A", lease_globs: ["src/a/**"] }],
        })
      ).swarm.id,
    ).toBe("swm_1");
    expect((await client.listSwarms(ORG_ID, ROOM_ID)).swarms).toHaveLength(1);
    expect(
      (await client.advanceSwarm(ORG_ID, ROOM_ID, "swm_1", { recover_stale: true })).swarm.status,
    ).toBe("completed");
    expect(
      (await client.createCheckpoint(ORG_ID, ROOM_ID, { label: "pre-migration" })).checkpoint.id,
    ).toBe("chk_1");
    expect(
      (await client.createRoomBranch(ORG_ID, ROOM_ID, "chk_1", { name: "spec-v2" })).branch_room_id,
    ).toBe("room_branch_1");
    expect(
      (
        await client.queryKnowledgeGraph(ORG_ID, ROOM_ID, {
          q: "auth",
          kind: "decision",
          includeInherited: true,
        })
      ).nodes,
    ).toHaveLength(1);
    expect(
      (await client.generateComplianceBundle(ORG_ID, { framework: "eu_ai_act", window_days: 30 }))
        .markdown_report,
    ).toContain("Compliance Report");
    expect(
      (await client.runWatchdogScan(ORG_ID, ROOM_ID, { dry_run: true })).resilience_score,
    ).toBe(98);

    // Verify query strings & traceparent header were sent accurately
    const traceCall = calls.find((c) => c.path.endsWith("/traces/spans"));
    expect(traceCall?.headers.get("traceparent")).toBe(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );
    const kgCall = calls.find((c) => c.path.includes("/kg/query"));
    expect(kgCall?.path).toContain("q=auth");
    expect(kgCall?.path).toContain("kind=decision");
    expect(kgCall?.path).toContain("include_inherited=1");
  });
});
