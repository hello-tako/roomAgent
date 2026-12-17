import { brandUrls, sha256Hex } from "@ai-company/domain";
import { STAGING_D1_DATABASE_ID, PUBLIC_D1_DATABASE_ID } from "@ai-company/db";
import { ROLE_TEMPLATES } from "@ai-company/policy";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import manifest from "../../../deploy/d1/migrations.manifest.json";
import { kumiroPlanDigest, registerKumiroBootstrapRoutes } from "../src/kumiro-bootstrap-route";

const issuer = "https://fixture-bootstrap.cloudflareaccess.com",
  email = "synthetic@example.invalid",
  subject = "only-local-fixture";
const aud = "ac".repeat(32),
  ordinary = "ca".repeat(32);
const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
registerKumiroBootstrapRoutes(app);
const b64 = (v: Uint8Array) =>
  btoa(String.fromCharCode(...v))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const encode = (x: unknown) => b64(new TextEncoder().encode(JSON.stringify(x)));
let signing: CryptoKey;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  signing = pair.privateKey;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== issuer + "/cdn-cgi/access/certs") throw Error("Network disabled");
    return Response.json({ keys: [{ ...pub, kid: "fixture", alg: "RS256" }] });
  });
});
afterAll(() => vi.restoreAllMocks());
afterEach(async () => {
  await env.DB.prepare("DELETE FROM d1_migrations WHERE name='extra_local_fixture.sql'").run();
  await env.DB.prepare("DELETE FROM human_users WHERE id='usr_fixture'").run();
});
async function jwt(overrides: Record<string, unknown> = {}) {
  const m =
    encode({ alg: "RS256", kid: "fixture" }) +
    "." +
    encode({
      iss: issuer,
      email,
      sub: subject,
      aud: [aud],
      exp: Math.floor(Date.now() / 1000) + 120,
      type: "app",
      ...overrides,
    });
  return (
    m +
    "." +
    b64(
      new Uint8Array(
        await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signing, new TextEncoder().encode(m)),
      ),
    )
  );
}
async function plan() {
  return {
    environment: "prod-kumiro",
    worker: "kumiro-api",
    databaseName: "kumiro-prod-db",
    accountId: "12".repeat(16),
    zoneId: "21".repeat(16),
    databaseId: crypto.randomUUID(),
    issuer,
    subject,
    email,
    orgName: "Synthetic organization",
    ownerDisplayName: "Synthetic owner",
    approvalRef: "fixture-approval",
    adminAudience: aud,
    repositorySha: "de".repeat(20),
    schemaDigest: await sha256Hex(
      JSON.stringify(manifest.migrations.map((m) => [m.name, m.sha256])),
    ),
    expiresAt: String(Math.floor(Date.now() / 1000) + 300),
  };
}
type Plan = Awaited<ReturnType<typeof plan>>;
async function req(
  p: Plan,
  opts: {
    env?: Partial<Record<string, string>>;
    token?: string;
    origin?: string;
    extraHeaders?: Record<string, string>;
    contents?: string;
  } = {},
) {
  return app.request(
    (opts.origin ?? brandUrls("prod-kumiro").API_URL) + "/admin/bootstrap/first-owner",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-access-jwt-assertion": opts.token ?? (await jwt()),
        ...opts.extraHeaders,
      },
      body: opts.contents ?? JSON.stringify(p),
    },
    {
      DB: env.DB,
      ENV: "prod-kumiro",
      ACCESS_TEAM_DOMAIN: issuer,
      ADMIN_ACCESS_AUD: aud,
      ACCESS_AUD: ordinary,
      KUMIRO_FIRST_OWNER: "enabled",
      KUMIRO_RELEASE_SHA: p.repositorySha,
      KUMIRO_BOOTSTRAP_DIGEST: await kumiroPlanDigest(p),
      ...opts.env,
    },
  );
}
async function receipt(p: Plan, dbid = p.databaseId) {
  const d = await kumiroPlanDigest(p);
  await env.DB.prepare(
    "INSERT INTO platform_audit(id,actor,action,target,reason,created_at,idem,payload_hash) VALUES(?,'release-operator','first-owner.approved',?,'fixture',CURRENT_TIMESTAMP,?,?)",
  )
    .bind("kumiro-receipt-" + d, dbid, d, d)
    .run();
}
const count = (
  table: "platform_admins" | "human_users" | "human_identities" | "organizations" | "roles",
) => env.DB.prepare("SELECT count(*) AS n FROM " + table).first("n");
it("does not enable bootstrap on other hosts, without opt-in, or with a staging or fixture flag", async () => {
  const p = await plan();
  for (const vars of [
    { ENV: "staging" },
    { KUMIRO_FIRST_OWNER: "" },
    { STAGING_OPERATOR_BOOTSTRAP: "enabled" },
    { LOCAL_PRODUCT_FIXTURE: "enabled" },
  ])
    expect((await req(p, { env: vars })).status).toBe(404);
  expect((await req(p, { origin: "https://unrelated.localhost" })).status).toBe(404);
  expect(await count("platform_admins")).toBe(0);
});
it("rejects invalid Access proof, ordinary audience or mismatch on signed subject; no implicit headers", async () => {
  const p = await plan();
  for (const token of [
    "",
    await jwt({ aud: [ordinary] }),
    await jwt({ exp: 1 }),
    "fixture.invalid.signature",
  ])
    expect(
      (await req(p, { token, extraHeaders: { "cf-access-authenticated-user-email": email } }))
        .status,
    ).toBe(401);
  for (const token of [
    await jwt({ sub: "other-subject" }),
    await jwt({ email: "other@example.invalid" }),
  ])
    expect((await req(p, { token })).status).toBe(403);
  expect((await req(p, { env: { ACCESS_AUD: aud } })).status).toBe(403);
  expect((await req(p, { extraHeaders: { origin: "https://browser.localhost" } })).status).toBe(
    403,
  );
  expect(await count("platform_admins")).toBe(0);
});
it("rejects stale, legacy, placeholder, unapproved or altered releases before any writes", async () => {
  const p = await plan();
  for (const change of [
    { expiresAt: "1000000000" },
    { expiresAt: String(Math.floor(Date.now() / 1000) + 7200) },
    { databaseId: PUBLIC_D1_DATABASE_ID },
    { databaseId: STAGING_D1_DATABASE_ID },
    { databaseId: "00000000-0000-4000-8000-000000000001" },
    { databaseName: "legacy" },
    { schemaDigest: "ab".repeat(32) },
  ])
    expect((await req({ ...p, ...change })).status).toBe(403);
  expect((await req(p, { env: { KUMIRO_BOOTSTRAP_DIGEST: "" } })).status).toBe(403);
  expect((await req(p, { env: { KUMIRO_RELEASE_SHA: "ef".repeat(20) } })).status).toBe(403);
  expect(
    (await req(p, { contents: JSON.stringify({ ...p, orgName: "Other organization" }) })).status,
  ).toBe(403);
  expect((await req(p, { contents: "x".repeat(4100) })).status).toBe(413);
  expect(await count("human_users")).toBe(0);
});
it("requires an approval receipt physically present in the bound D1 and an exact ledger", async () => {
  const p = await plan();
  expect((await req(p)).status).toBe(409);
  await receipt(p, "different-physical-database");
  expect((await req(p)).status).toBe(409);
  const next = await plan();
  await receipt(next);
  await env.DB.prepare("INSERT INTO d1_migrations(name) VALUES('extra_local_fixture.sql')").run();
  expect((await req(next)).status).toBe(409);
  expect(await count("human_users")).toBe(0);
});
it("must not touch partially initialized DB; failed transaction creates nothing else", async () => {
  const p = await plan();
  await receipt(p);
  await env.DB.prepare(
    "INSERT INTO human_users(id,display_name,created_at) VALUES('usr_fixture','fixture',CURRENT_TIMESTAMP)",
  ).run();
  expect((await req(p)).status).toBe(409);
  expect(await count("platform_admins")).toBe(0);
  expect(await count("human_users")).toBe(1);
});
it("two simultaneous calls create one org, roles, owner identity, admin and audit in one transaction", async () => {
  const p = await plan();
  await receipt(p);
  const responses = await Promise.all([req(p), req(p)]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(await responses.find((r) => r.status === 201)!.json()).toEqual({
    state: "FIRST_OWNER_CREATED",
  });
  for (const table of [
    "human_users",
    "human_identities",
    "organizations",
    "platform_admins",
  ] as const)
    expect(await count(table)).toBe(1);
  expect(await count("roles")).toBe(ROLE_TEMPLATES.length);
  expect(await env.DB.prepare("SELECT subject FROM human_identities").first("subject")).toBe(
    p.subject,
  );
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM platform_audit WHERE action='first-owner.created' AND target IN (SELECT id FROM human_identities)",
    ).first("n"),
  ).toBe(1);
  expect((await req(p)).status).toBe(409);
});
