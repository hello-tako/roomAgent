import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerPlatformAdmin } from "../src/platform-admin";
import { createStudio, hire } from "./helpers";

// Local-only signer/JWKS and synthetic .invalid identities; no Access tenant is contacted.
const issuer = "https://kumiro-admin-test.cloudflareaccess.com";
const adminAud = "b".repeat(64),
  consoleAud = "a".repeat(64),
  email = "operator@example.invalid";
const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
registerPlatformAdmin(app);
let signing: CryptoKey, token: string, lowToken: string;
function b64(b: Uint8Array) {
  return btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
async function jwt(audience: string, actor: string) {
  const now = Math.floor(Date.now() / 1000),
    encode = (v: unknown) => b64(new TextEncoder().encode(JSON.stringify(v)));
  const message =
    encode({ alg: "RS256", kid: "local-only" }) +
    "." +
    encode({
      iss: issuer,
      aud: [audience],
      sub: "fixture-" + actor,
      email: actor,
      exp: now + 300,
      iat: now,
      type: "app",
    });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signing,
    new TextEncoder().encode(message),
  );
  return message + "." + b64(new Uint8Array(signature));
}
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  signing = pair.privateKey;
  const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== issuer + "/cdn-cgi/access/certs") throw new Error("Unexpected outbound request");
    return Response.json({ keys: [{ ...publicKey, kid: "local-only", alg: "RS256" }] });
  });
  token = await jwt(adminAud, email);
  lowToken = await jwt(consoleAud, email);
});
afterAll(() => vi.restoreAllMocks());
function call(
  path: string,
  opts: {
    jwt?: string;
    body?: unknown;
    key?: string;
    aud?: string;
    headers?: Record<string, string>;
    bindings?: Partial<Env> & { PLATFORM_BREAK_GLASS?: string };
  } = {},
) {
  const headers = new Headers(opts.headers);
  if (opts.jwt) headers.set("cf-access-jwt-assertion", opts.jwt);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  if (opts.key) headers.set("x-idempotency-key", opts.key);
  const bindings = {
    ...env,
    PLATFORM_BREAK_GLASS: "disabled",
    DB: env.DB,
    AGENT: env.AGENT,
    ACCESS_TEAM_DOMAIN: issuer,
    ACCESS_AUD: consoleAud,
    ADMIN_ACCESS_AUD: opts.aud ?? adminAud,
    ...opts.bindings,
  };
  return app.request(
    "https://fixture.invalid/admin/" + path,
    {
      method: opts.body !== undefined ? "POST" : "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    },
    bindings,
  );
}
async function allow() {
  await env.DB.prepare("INSERT OR IGNORE INTO platform_admins(email,created_at) VALUES(?,?)")
    .bind(email, new Date().toISOString())
    .run();
}
describe("platform admin Hono routes on local workerd and D1", () => {
  it("denies missing identity and nonmembers (including any normal console or org owner)", async () => {
    await env.DB.prepare("DELETE FROM platform_admins").run();
    const { org } = await createStudio("Nonmember");
    for (const path of [
      "me",
      "overview",
      "orgs",
      "orgs/" + org.id,
      "agents",
      "tasks",
      "leases",
      "github",
      "waitlist",
      "waitlist.csv",
      "audit",
      "flags",
      "rooms/example/messages",
    ]) {
      const response = await call(path, { jwt: token });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Access denied" });
    }
    expect(
      (await call("me", { headers: { "cf-access-authenticated-user-email": email } })).status,
    ).toBe(403);
    expect(
      (await call("orgs/" + org.id + "/lock", { jwt: token, key: "key-denied", body: {} })).status,
    ).toBe(403);
  });
  it("requires the distinct admin audience and rechecks allowlist on each request", async () => {
    await allow();
    expect((await call("me", { jwt: lowToken })).status).toBe(403);
    expect((await call("me", { jwt: lowToken, aud: consoleAud })).status).toBe(403);
    expect((await call("me", { jwt: token })).status).toBe(200);
    await env.DB.prepare("DELETE FROM platform_admins WHERE email=?").bind(email).run();
    expect((await call("overview", { jwt: token })).status).toBe(403);
  });
  it("A13 accepts an unset console ACCESS_AUD (prod) and still rejects console tokens", async () => {
    await allow();
    const prod = { ACCESS_AUD: undefined } as Partial<Env>;
    expect((await call("me", { jwt: token, bindings: prod })).status).toBe(200);
    expect((await call("me", { jwt: lowToken, bindings: prod })).status).toBe(403);
  });
  it("returns explicit metadata only; no browsable room-content or emergency GET route", async () => {
    await allow();
    for (const path of [
      "overview",
      "orgs",
      "agents",
      "tasks",
      "leases",
      "github",
      "audit",
      "flags",
    ]) {
      const res = await call(path, { jwt: token });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.text();
      expect(body).not.toMatch(/join_code|token_hash|room_messages|objective|paths_json/);
    }
    for (const path of [
      "rooms/example/messages",
      "rooms/example/messages?reason=example",
      "messages",
      "break-glass",
    ])
      expect((await call(path, { jwt: token })).status).toBe(404);
  });
  it("serializes concurrent same-key mutations; conflicting payloads cannot alter state or audit", async () => {
    await allow();
    const { org } = await createStudio("Receipt example");
    const path = "orgs/" + org.id + "/flags",
      key = "same-" + crypto.randomUUID();
    const [a, b] = await Promise.all([
      call(path, { jwt: token, key, body: { memory: false, dag: true } }),
      call(path, { jwt: token, key, body: { dag: true, memory: false } }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await call(path, { jwt: token, key, body: { memory: true, dag: true } })).status).toBe(
      409,
    );
    expect((await call("orgs/" + org.id + "/lock", { jwt: token, key, body: {} })).status).toBe(
      409,
    );
    const r = await env.DB.prepare(
      "SELECT memory,dag,locked FROM platform_org_controls WHERE org_id=?",
    )
      .bind(org.id)
      .first();
    expect(r).toEqual({ memory: 0, dag: 1, locked: 0 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) n FROM platform_audit WHERE actor=? AND idem=?")
        .bind(email, key)
        .first("n"),
    ).toBe(1);
    const detail = await (await call("orgs/" + org.id, { jwt: token })).json();
    expect(detail).toMatchObject({
      id: org.id,
      locked: false,
      flags: { signup: true, memory: false, dag: true },
    });
  });
  it("requires idempotency and actual booleans, rejects unknown fields and unknown targets", async () => {
    await allow();
    const { org } = await createStudio("Input checks");
    for (const body of [
      {},
      { memory: "yes" },
      { owner: true },
      { memory: true, body: "not allowed" },
    ])
      expect(
        (
          await call("orgs/" + org.id + "/flags", {
            jwt: token,
            key: "bad-" + crypto.randomUUID(),
            body,
          })
        ).status,
      ).toBe(400);
    expect((await call("orgs/" + org.id + "/lock", { jwt: token, body: {} })).status).toBe(400);
    expect(
      (
        await call("orgs/no-such-org/lock", {
          jwt: token,
          key: "missing-" + crypto.randomUUID(),
          body: {},
        })
      ).status,
    ).toBe(404);
  });
  it("records a single waitlist decision; detail-free lists and explicit formula-safe CSV", async () => {
    await allow();
    const id = crypto.randomUUID(),
      now = new Date().toISOString(),
      address = id + "@example.invalid";
    await env.DB.prepare(
      "INSERT INTO platform_waitlist(id,email,company,note,created_at) VALUES(?,?,?,?,?)",
    )
      .bind(id, address, "=untrusted cell", "private fixture note", now)
      .run();
    const key = "decision-" + crypto.randomUUID();
    const path = "waitlist/" + id + "/approve";
    expect((await call(path, { jwt: token, key, body: {} })).status).toBe(200);
    expect((await call(path, { jwt: token, key, body: {} })).status).toBe(200);
    expect(
      (
        await call("waitlist/" + id + "/reject", {
          jwt: token,
          key: "new-" + crypto.randomUUID(),
          body: {},
        })
      ).status,
    ).toBe(409);
    const index = await (await call("waitlist", { jwt: token })).text();
    expect(index).not.toContain(address);
    expect(index).not.toContain("private fixture note");
    expect(index).toContain("approved");
    const csv = await call("waitlist.csv", { jwt: token });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(await csv.text()).toContain('"\'=untrusted cell"');
    expect(
      await env.DB.prepare(
        "SELECT count(*) n FROM platform_audit WHERE action='view.waitlist.export' AND actor=?",
      )
        .bind(email)
        .first("n"),
    ).toBeGreaterThan(0);
    const filtered = await (
      await call("audit?actor=" + encodeURIComponent(email) + "&action=waitlist.approve", {
        jwt: token,
      })
    ).json<{ items: { action: string }[] }>();
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every((x) => x.action === "waitlist.approve")).toBe(true);
  });
});

it("replays a pending external reset with the same key, without claiming success after RPC failure", async () => {
  await allow();
  const { store, org } = await createStudio("Reset retry fixture");
  const agent = await hire(store, org.id, "Synthetic agent");
  const key = "reset-" + crypto.randomUUID(),
    calls: string[] = [];
  const binding = {
    getByName(name: string) {
      expect(name).toBe("agent:" + org.id + ":" + agent.id);
      return {
        async resetPlatformRecovery(args: {
          orgId: string;
          employeeId: string;
          adminEmail: string;
          idempotencyKey: string;
        }) {
          expect(args).toEqual({
            orgId: org.id,
            employeeId: agent.id,
            adminEmail: email,
            idempotencyKey: key,
          });
          calls.push(args.idempotencyKey);
          if (calls.length === 1) throw new Error("simulated interrupted RPC");
          return { reason: "ALLOWED" };
        },
      };
    },
  } as unknown as Env["AGENT"];
  const req = () =>
    call("agents/" + agent.id + "/reset-breaker", {
      jwt: token,
      key,
      body: {},
      bindings: { AGENT: binding },
    });
  expect((await req()).status).toBe(503);
  expect((await req()).status).toBe(200);
  expect(calls).toEqual([key, key]);
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM platform_audit WHERE action='agent.reset.requested' AND idem=?",
    )
      .bind(key)
      .first("n"),
  ).toBe(1);
});
it("atomically rolls back the audit receipt when a D1 mutation fails", async () => {
  await allow();
  const { org } = await createStudio("Atomic failure fixture");
  const key = "atomic-" + crypto.randomUUID();
  await env.DB.prepare(
    "CREATE TRIGGER reject_fixture BEFORE INSERT ON platform_org_controls BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  ).run();
  try {
    expect((await call("orgs/" + org.id + "/lock", { jwt: token, key, body: {} })).status).toBe(
      503,
    );
    expect(
      await env.DB.prepare("SELECT count(*) n FROM platform_audit WHERE actor=? AND idem=?")
        .bind(email, key)
        .first("n"),
    ).toBe(0);
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_fixture").run();
  }
});

it("break-glass is off by default; an enabled request requires a real scoped room, incident and approved reason", async () => {
  await allow();
  const { org, store } = await createStudio("Incident validation"),
    other = await createStudio("Other tenant");
  const room = await store.createRoom(org.id, { name: "Local incident room", departmentId: null });
  const good = { incident: "INC-1203", reason: "tenant-incident" },
    path = "break-glass/" + org.id + "/" + room.id;
  const deniedCall = await call(path, { jwt: token, key: crypto.randomUUID(), body: good });
  expect(deniedCall.status).toBe(403);
  const enabled = { PLATFORM_BREAK_GLASS: "enabled" };
  expect(
    (await call(path, { jwt: lowToken, key: crypto.randomUUID(), body: good, bindings: enabled }))
      .status,
  ).toBe(403);
  for (const body of [
    { incident: "INC-1203" },
    { ...good, reason: "freeform-secret-example" },
    { ...good, note: "extra" },
    { incident: "", reason: "tenant-incident" },
  ]) {
    expect(
      (await call(path, { jwt: token, key: crypto.randomUUID(), body, bindings: enabled })).status,
    ).toBe(400);
  }
  expect(
    (
      await call("break-glass/" + other.org.id + "/" + room.id, {
        jwt: token,
        key: crypto.randomUUID(),
        body: good,
        bindings: enabled,
      })
    ).status,
  ).toBe(404);
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) n FROM platform_audit WHERE action='room.break_glass' AND target=?",
    )
      .bind(room.id)
      .first("n"),
  ).toBe(0);
});
it("persists a scoped receipt before the sole bounded redacted disclosure; no response or body in audit", async () => {
  await allow();
  const { org, store } = await createStudio("Incident grant"),
    room = await store.createRoom(org.id, { name: "Grant fixture", departmentId: null });
  const key = crypto.randomUUID(),
    path = "break-glass/" + org.id + "/" + room.id,
    body = { incident: "INC-234", reason: "security-incident" };
  let count = 0;
  const binding = {
    getByName(name: string) {
      expect(name).toBe("room:" + org.id + ":" + room.id);
      return {
        async readPlatformIncident(input: {
          orgId: string;
          roomId: string;
          adminEmail: string;
          auditId: string;
        }) {
          count++;
          expect(input).toMatchObject({ orgId: org.id, roomId: room.id, adminEmail: email });
          const r = await env.DB.prepare(
            "SELECT org_id,target,actor,action,reason FROM platform_audit WHERE id=?",
          )
            .bind(input.auditId)
            .first();
          expect(r).toEqual({
            org_id: org.id,
            target: room.id,
            actor: email,
            action: "room.break_glass",
            reason: "INC-234: Investigate a declared security incident",
          });
          return {
            reason: "ALLOWED",
            items: [
              {
                seq: 4,
                at: null,
                body: "Synthetic-only note. Bearer " + "x".repeat(32),
                unlisted: "must not leave room",
              },
              { seq: 3, at: null, body: "x".repeat(650) },
              { seq: 2, at: null, body: "plain example" },
              { seq: 1, at: null, body: "over limit" },
            ],
          };
        },
      };
    },
  } as unknown as Env["ROOM"];
  const opts = {
    jwt: token,
    key,
    body,
    bindings: { PLATFORM_BREAK_GLASS: "enabled", ROOM: binding },
  };
  const responses = await Promise.all([call(path, opts), call(path, opts)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const resp = responses.find((r) => r.status === 200)!;
  expect(resp.headers.get("cache-control")).toBe("no-store");
  const json = await resp.json<{ items: { seq: number; at: string | null; body: string }[] }>();
  expect(json.items).toHaveLength(3);
  expect(json.items[0]).toEqual({
    seq: 4,
    at: null,
    body: "Synthetic-only note. Bearer [REDACTED]",
  });
  expect(json.items[1]?.body.length).toBe(512);
  expect(count).toBe(1);
  const persisted = await env.DB.prepare("SELECT * FROM platform_audit WHERE actor=? AND idem=?")
    .bind(email, key)
    .first();
  expect(JSON.stringify(persisted)).not.toContain("Synthetic-only note");
  expect((await call(path, { ...opts, body: { ...body, incident: "INC-987" } })).status).toBe(409);
});
