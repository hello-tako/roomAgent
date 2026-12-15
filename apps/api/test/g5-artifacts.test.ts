import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import * as Y from "yjs";
import worker from "../src/index";
import { readArtifactVersion } from "../src/room-artifacts";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

const off = Object.create(env, { V7_GATEWAY_ENABLED: { value: "0" } }) as Env;
const initial = {
  type: "document",
  title: "placeholder-title",
  regions: [{ text: "Chào" }, { text: "bạn" }],
};
type Auth = { token: string; employee?: string };
type Reply = {
  artifact: {
    id: string;
    seq: number;
    regions: { id: string; text: string }[];
    proposals: { id: string }[];
  };
  proposal: { id: string };
  lease: { generation: number };
  version: { sha256: string };
  update: string;
  state_vector: string;
  seq: number;
};
async function setup() {
  const { org, store } = await createStudio("placeholder-org");
  const orgId = org.id;
  const roomId = (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null }))
    .id;
  const owner = { orgId, actorId: org.createdByUserId, actorType: "human" as const };
  const stub = organizationStub(orgId);
  const human = { token: (await stub.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token! };
  async function agent(role: string, join = true) {
    const employeeId = (await hire(store, orgId, `placeholder-${role}`)).id;
    await stub.adoptEmployee({ ...owner, employeeId });
    await stub.assignRole({
      ...owner,
      employeeId,
      roleId: (await store.getRoleByCode(orgId, role))!.id,
    });
    if (join) await store.addRoomMember(orgId, roomId, employeeId);
    const scopes = [
      "artifact.read",
      "artifact.create",
      role === "manager" ? "artifact.review" : "artifact.modify",
    ];
    return { ...(await openBrowserSession(org, employeeId, scopes)), employee: employeeId };
  }
  const request = (
    path: string,
    body?: unknown,
    auth: Auth = human,
    room = roomId,
    bindings: Env = env,
  ) =>
    worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgId}/rooms/${room}/ops/artifacts${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${auth.token}`,
          "content-type": "application/json",
          ...(auth.employee ? { "x-employee-id": auth.employee } : {}),
        },
        body: JSON.stringify(body),
      }),
      bindings,
    );
  const api = async (path: string, body?: unknown, auth?: Auth, status = 200) => {
    const response = await request(path, body, auth);
    const json = await response.json<Reply>();
    expect(response.status, `${path}: ${JSON.stringify(json)}`).toBe(status);
    return json;
  };
  const { artifact } = await api("", initial);
  return {
    agent,
    owner,
    roomId,
    orgId,
    store,
    api,
    request,
    artifact,
    url: `/${artifact.id}`,
    human,
  };
}

it("fences two agents, tracks human choices and binds reviews and approvals to immutable versions", async () => {
  const { agent, api, artifact, url, owner, roomId } = await setup();
  const a = await agent("employee");
  const b = await agent("manager");
  const [one, two] = artifact.regions.map((r) => ({ region_id: r.id }));
  const lease = url + "/lease";
  const proposals = url + "/proposals";
  const versions = url + "/versions";
  await api(url + "/sync", {}, a, 403);
  const [first, second] = await Promise.all([api(lease, one, a), api(lease, two, b)]);
  expect(first.lease.generation).toBe(1);
  expect(second.lease.generation).toBe(1);
  await api(lease, one, b, 409);
  await api(lease, { ...one, action: "renew", generation: 1 }, b, 409);
  await api(lease, { ...one, action: "release", generation: 1 }, a);
  expect((await api(lease, one, a)).lease.generation).toBe(2);
  await api(lease, { ...one, action: "renew", generation: 2 }, a);
  const edit = { ...one, before: "Chào", after: "Xin chào", generation: 2 };
  await api(proposals, { ...edit, generation: 1 }, a, 409);
  await api(proposals, edit, b, 409);
  const { proposal: p } = await api(proposals, edit, a);
  expect((await api(proposals, edit, a)).proposal.id).toBe(p.id);
  const { proposal: q } = await api(
    proposals,
    { ...two, before: "bạn", after: "thế giới", generation: 1 },
    b,
  );
  expect((await api(url)).artifact.regions).toEqual(artifact.regions);
  const accept = `${proposals}/${p.id}/decision`;
  const reject = `${proposals}/${q.id}/decision`;
  await api(accept, { decision: "accept" }, a, 403);
  await api(reject, { decision: "reject" });
  const accepted = (await api(accept, { decision: "accept" })).artifact;
  expect(accepted).toMatchObject({
    regions: [{ ...artifact.regions[0], text: "Xin chào" }, artifact.regions[1]],
    proposals: [{ status: "accepted" }, { status: "rejected" }],
    canonical_version: 0,
  });
  await api(accept, { decision: "accept" }, undefined, 409);
  await api(versions, { seq: artifact.seq }, a, 409);
  const { seq } = accepted;
  const {
    version: { sha256 },
  } = await api(versions, { seq }, a);
  expect((await api(versions, { seq }, a)).version).toMatchObject({ version: 1, sha256 });
  await api(versions + "/1/approve", { sha256 }, undefined, 409);
  await api(versions + "/1/review", { verdict: "PASS", comment: "placeholder-review" }, b);
  await api(versions + "/1/approve", { sha256: "placeholder-wrong" }, undefined, 409);
  await api(versions + "/1/approve", { sha256 });
  await api(versions + "/1/review", { verdict: "FAIL" }, b, 409);
  const { proposal: r } = await api(
    proposals,
    { ...edit, before: edit.after, after: "Tạm biệt" },
    a,
  );
  const next = (await api(`${proposals}/${r.id}/decision`, { decision: "accept" })).artifact;
  await api(versions, { seq: next.seq });
  await api(versions + "/2/review", { verdict: "PASS" }, undefined, 403);
  await api(versions + "/2/review", { verdict: "PASS" }, b);
  const secondVersion = await api(versions + "/2");
  await api(versions + "/2/approve", { sha256: secondVersion.version.sha256 }, undefined, 403);
  expect(await api(versions + "/1")).toMatchObject({
    regions: accepted.regions,
    version: { review: "PASS", approved_by: owner.actorId, reviewed_by: b.employee, sha256 },
  });
  expect(
    await readArtifactVersion(env, { ...owner, roomId, role: "owner" }, artifact.id, 2),
  ).toEqual(secondVersion);
  expect(await api("")).toMatchObject({
    artifacts: [{ id: artifact.id, canonical_version: 2, approved_version: 1 }],
  });
});

const pack = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unpack = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
it("converges concurrent text edits, ignores repeats and rejects stale proposals and structural edits", async () => {
  const { url, agent, api, artifact } = await setup();
  const a = await agent("employee");
  const region_id = artifact.regions[0]!.id;
  await api(url + "/lease", { region_id }, a);
  const { proposal } = await api(
    url + "/proposals",
    { region_id, before: "Chào", after: "Xin chào", generation: 1 },
    a,
  );
  const sync = url + "/sync";
  const base = await api(sync, {});
  const clients = [new Y.Doc(), new Y.Doc()];
  const text = (doc: Y.Doc) => doc.getMap<Y.Text>("regions").get(region_id)!;
  const edits = clients.map((doc, i) => {
    Y.applyUpdate(doc, unpack(base.update));
    text(doc).insert(i ? 4 : 0, i ? "!" : "Xin ");
    return {
      update: pack(Y.encodeStateAsUpdate(doc, unpack(base.state_vector))),
      state_vector: pack(Y.encodeStateVector(doc)),
    };
  });
  await Promise.all(edits.map((edit) => api(sync, edit)));
  expect((await api(sync, edits[0])).seq).toBe(base.seq + 2);
  for (const doc of clients) {
    const delta = await api(sync, { state_vector: pack(Y.encodeStateVector(doc)) });
    expect(delta.update.length).toBeLessThan(base.update.length);
    Y.applyUpdate(doc, unpack(delta.update));
    expect(text(doc).toString()).toBe("Xin Chào!");
  }
  await api(`${url}/proposals/${proposal.id}/decision`, { decision: "accept" }, undefined, 409);
  const changed = clients[0]!;
  const vector = Y.encodeStateVector(changed);
  changed.getMap("regions").delete(region_id);
  await api(sync, { update: pack(Y.encodeStateAsUpdate(changed, vector)) }, undefined, 400);
  await api(sync, { update: "invalid!" }, undefined, 400);
  expect((await api(url)).artifact.regions[0]).toEqual({ id: region_id, text: "Xin Chào!" });
});

it("isolates every operation by V7 flag, organization, room and membership", async () => {
  const { roomId, agent, orgId, request, human, store, url } = await setup();
  const outsider = await agent("manager", false);
  const foreign = await createStudio("placeholder-foreign");
  const other = (
    await foreign.store.createRoom(foreign.org.id, {
      name: "placeholder-other",
      departmentId: null,
    })
  ).id;
  const sibling = (
    await store.createRoom(orgId, { name: "placeholder-sibling", departmentId: null })
  ).id;
  const paths = ["", url, url + "/versions/1"];
  for (const route of [
    ...paths,
    "",
    ...[
      "sync",
      "lease",
      "proposals",
      "proposals/placeholder/decision",
      "versions",
      "versions/1/review",
      "versions/1/approve",
    ].map((p) => `${url}/${p}`),
  ].entries()) {
    const [i, path] = route;
    const body = i < paths.length ? undefined : {};
    expect((await request(path, body, human, roomId, off)).status, path).toBe(404);
    expect((await request(path, body, human, other)).status, path).toBe(404);
    expect((await request(path, body, outsider)).status, path).toBe(403);
  }
  expect((await request(url, undefined, human, sibling)).status).toBe(404);
  expect((await request(url + "/versions/1", undefined, human, sibling)).status).toBe(404);
});

it("keeps the draft recoverable if a snapshot write cannot be verified", async () => {
  const { api, request, url, orgId, roomId, artifact } = await setup();
  const hash = await runInDurableObject(roomStub(orgId, roomId), async (_, state) => {
    const row = state.storage.sql
      .exec<{ state: ArrayBuffer }>("SELECT state FROM drafts WHERE id=?", artifact.id)
      .one();
    const digest = await crypto.subtle.digest("SHA-256", row.state);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });
  const key = `org/${orgId}/project/${roomId}/artifact/collab/${artifact.id}/${hash}.yjs`;
  await env.ARTIFACTS.put(key, "placeholder-incomplete");
  const submit = url + "/versions";
  const body = { seq: artifact.seq };
  await api(submit, body, undefined, 503);
  expect((await api(url)).artifact).toEqual(artifact);
  await env.ARTIFACTS.delete(key);
  const results = await Promise.all([request(submit, body), request(submit, body)]);
  for (const result of results) {
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ version: { version: 1, sha256: hash } });
  }
  expect((await api(url)).artifact).toMatchObject({
    canonical_version: 1,
    versions: [{ version: 1 }],
  });
});

it("rejects expired leases, readonly agents and attempts to approve failed reviews", async () => {
  const { api, agent, orgId, roomId, artifact, url } = await setup();
  const a = await agent("employee");
  const b = await agent("manager");
  const region_id = artifact.regions[0]!.id;
  const lease = url + "/lease";
  await api(lease, { region_id }, a);
  await runInDurableObject(roomStub(orgId, roomId), (_, state) => {
    state.storage.sql.exec("UPDATE region_leases SET expires_at=1");
  });
  await api(lease, { region_id, action: "renew", generation: 1 }, a, 409);
  expect((await api(lease, { region_id }, b)).lease.generation).toBe(2);
  const { version } = await api(url + "/versions", { seq: artifact.seq }, a);
  await api(url + "/versions/1/review", { verdict: "REVISION_REQUIRED" }, b);
  await api(url + "/versions/1/approve", { sha256: version.sha256 }, undefined, 409);
  await env.DB.prepare(
    "INSERT INTO room_roles(org_id,room_id,actor_type,actor_id,role) VALUES (?,?,'employee',?,'agent_readonly')",
  )
    .bind(orgId, roomId, b.employee)
    .run();
  await api(lease, { region_id }, b, 403);
  for (const path of ["", url, url + "/versions/1"]) await api(path, undefined, b);
});

it("advances the stored epoch on compaction and requires a fresh client state", async () => {
  const { orgId, roomId, url, api, artifact } = await setup();
  const path = url + "/sync";
  const base = await api(path, {});
  const doc = new Y.Doc();
  Y.applyUpdate(doc, unpack(base.update));
  const text = doc.getMap<Y.Text>("regions").get(artifact.regions[0]!.id)!;
  doc.transact(() => {
    for (let i = 0; i < 12000; i++) {
      doc.clientID = 0xf0000000 + i;
      text.insert(0, "x-");
      text.delete(1, 1);
    }
  });
  const bytes = Y.encodeStateAsUpdate(doc);
  expect(bytes.length).toBeGreaterThan(512 * 1024 * 0.6);
  await runInDurableObject(roomStub(orgId, roomId), (_, state) => {
    state.storage.sql.exec("UPDATE drafts SET state=? WHERE id=?", bytes, artifact.id);
  });
  const vector = Y.encodeStateVector(doc);
  doc.clientID = 0xe0000000;
  text.insert(0, "!");
  const reset = await api(path, { update: pack(Y.encodeStateAsUpdate(doc, vector)), epoch: 0 });
  expect(reset).toMatchObject({ reset: true, epoch: 1, seq: 2 });
  const stale = await api(path, { epoch: 0, state_vector: base.state_vector }, undefined, 409);
  expect(stale).toMatchObject({ error: { code: "RESYNC_REQUIRED" } });
  await api(path, { update: base.update }, undefined, 409);
  const fresh = await api(path, {});
  expect(fresh).toMatchObject({ epoch: 1, seq: 2, update: reset.update });
  await api(path, { epoch: 1, state_vector: fresh.state_vector });
  expect((await api(url)).artifact.regions[0]).toEqual({
    id: artifact.regions[0]!.id,
    text: text.toString(),
  });
});

it("freezes accepted contributors across pages and separates author, reviewer and approver", async () => {
  const { agent, api, url, artifact, owner } = await setup();
  const writer = await agent("manager");
  const submitter = await agent("employee");
  const reviewer = await agent("manager");
  const region_id = artifact.regions[0]!.id;
  await api(url + "/lease", { region_id }, writer);
  const base = url + "/proposals";
  const propose = async (before: string, after: string) =>
    (await api(base, { region_id, generation: 1, before, after }, writer)).proposal.id;
  const decision = (id: string, decision: string) => api(`${base}/${id}/decision`, { decision });
  const first = await propose("Chào", "Welcome");
  const { artifact: edited } = await decision(first, "accept");
  for (let i = 0; i < 9; i++) await decision(await propose("Welcome", String(i)), "reject");
  expect((await api(url)).artifact.proposals.map((p) => p.id)).not.toContain(first);
  const versions = url + "/versions";
  const { version } = await api(versions, { seq: edited.seq }, submitter);
  expect(version).toMatchObject({
    contributors: [writer.employee],
    proposal_authors: [writer.employee],
  });
  await api(versions + "/1/review", { verdict: "PASS" }, writer, 403);
  await api(versions + "/1/review", { verdict: "PASS" }, reviewer);
  await api(versions + "/1/approve", { sha256: version.sha256 });
  expect((await api(versions + "/1")).version).toMatchObject({
    approved_by: owner.actorId,
    approved_role: "owner",
    contributors: [writer.employee],
  });
  const next = await decision(await propose("Welcome", "Again"), "accept");
  const v2 = (await api(versions, { seq: next.artifact.seq }, submitter)).version;
  await api(versions + "/2/review", { verdict: "PASS" });
  await api(versions + "/2/approve", { sha256: v2.sha256 }, undefined, 403);
});

it("binds human sync attribution to the committed revision and rejects self approval", async () => {
  const { agent, api, url, artifact, owner } = await setup();
  const writer = await agent("employee"),
    reviewer = await agent("manager");
  const base = await api(url + "/sync", {});
  const client = new Y.Doc();
  Y.applyUpdate(client, unpack(base.update));
  client.getMap<Y.Text>("regions").get(artifact.regions[0]!.id)!.insert(0, "Hi ");
  const update = pack(Y.encodeStateAsUpdate(client, unpack(base.state_vector)));
  const { seq } = await api(url + "/sync", { update });
  const { version } = await api(url + "/versions", { seq }, writer);
  expect(version).toMatchObject({ contributors: [owner.actorId], proposal_authors: [] });
  await api(url + "/versions/1/review", { verdict: "PASS" }, undefined, 403);
  await api(url + "/versions/1/review", { verdict: "PASS" }, reviewer);
  await api(url + "/versions/1/approve", { sha256: version.sha256 }, undefined, 403);
});

it("bounds lease renewals, lets only the owner revoke and fences older generations", async () => {
  const { agent, api, url, artifact } = await setup();
  const a = await agent("employee"),
    b = await agent("manager");
  const lease = url + "/lease",
    region_id = artifact.regions[0]!.id;
  const target = { region_id, generation: 1 };
  await api(lease, { region_id }, a);
  for (let i = 0; i < 4; i++) await api(lease, { ...target, action: "renew" }, a);
  await api(lease, { ...target, action: "renew" }, a, 409);
  await api(lease, { ...target, action: "revoke" }, b, 403);
  await api(lease, { ...target, action: "revoke" });
  expect((await api(lease, { region_id }, b)).lease.generation).toBe(2);
  await api(lease, { ...target, action: "revoke" }, undefined, 409);
  await api(lease, { ...target, action: "renew" }, a, 409);
});

it("charges the incoming UTF-8 proposal before admission, preserving idempotent retries", async () => {
  const { agent, api, url, artifact, orgId, roomId } = await setup();
  const a = await agent("employee"),
    region_id = artifact.regions[0]!.id;
  await api(url + "/lease", { region_id }, a);
  const edit = { region_id, generation: 1, before: "Chào", after: "à" };
  const path = url + "/proposals";
  await runInDurableObject(roomStub(orgId, roomId), (_, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < 16; i++)
      sql.exec(
        "INSERT INTO proposals VALUES (?,?,?,?,?,?,'pending',NULL)",
        artifact.id,
        `seed-${i}`,
        region_id,
        "",
        "x".repeat(32768 - 256 - (i === 0 ? 263 : 0)),
        a.employee,
      );
  });
  await api(path, { ...edit, after: "àx" }, a, 413);
  const { proposal } = await api(path, edit, a);
  expect((await api(path, edit, a)).proposal.id).toBe(proposal.id);
  await api(path, { ...edit, after: "x" }, a, 413);
});

it("prunes old decisions and unapproved revisions without deleting approved snapshots", async () => {
  const { agent, api, url, artifact, orgId, roomId } = await setup();
  const a = await agent("employee"),
    b = await agent("manager");
  const versions = url + "/versions";
  const { version } = await api(versions, { seq: 1 }, a);
  await api(versions + "/1/review", { verdict: "PASS" }, b);
  await api(versions + "/1/approve", { sha256: version.sha256 });
  const region_id = artifact.regions[0]!.id;
  const oldHash = "a".repeat(64);
  const key = `org/${orgId}/project/${roomId}/artifact/collab/${artifact.id}/${oldHash}.yjs`;
  await env.ARTIFACTS.put(key, "placeholder-retired");
  await runInDurableObject(roomStub(orgId, roomId), (_, state) => {
    const sql = state.storage.sql;
    for (let n = 2; n <= 51; n++)
      sql.exec(
        "INSERT INTO draft_versions(draft,version,seq,sha256,actor_id) VALUES (?,?,?,?,?)",
        artifact.id,
        n,
        n,
        oldHash.slice(0, 63) + (n === 2 ? "a" : "b"),
        a.employee,
      );
    sql.exec("UPDATE drafts SET canonical_version=51,seq=51 WHERE id=?", artifact.id);
    for (let i = 0; i < 64; i++)
      sql.exec(
        "INSERT INTO proposals VALUES (?,?,?,?,?,?,'rejected',NULL)",
        artifact.id,
        `seed-${i}`,
        region_id,
        "a",
        "b",
        a.employee,
      );
  });
  await api(url + "/lease", { region_id }, a);
  const { proposal } = await api(
    url + "/proposals",
    { region_id, generation: 1, before: "Chào", after: "Hi" },
    a,
  );
  await api(`${url}/proposals/${proposal.id}/decision`, { decision: "accept" });
  await api(versions, { seq: 52 }, a);
  expect((await api(versions + "/1")).version.sha256).toBe(version.sha256);
  await api(versions + "/2", undefined, undefined, 404);
  expect(await env.ARTIFACTS.head(key)).toBeNull();
  expect(
    await runInDurableObject(
      roomStub(orgId, roomId),
      (_, state) =>
        state.storage.sql.exec("SELECT COUNT(*) n FROM proposals WHERE draft=?", artifact.id).one()
          .n,
    ),
  ).toBe(64);
});

it("rejects invalid drafts, verifies R2 snapshots on read and purges both stores", async () => {
  const { api, roomId, orgId, url, artifact } = await setup();
  await api("", { ...initial, type: "unknown" }, undefined, 400);
  await api("", { ...initial, regions: [] }, undefined, 400);
  await api("", { ...initial, regions: [{ text: "á".repeat(17000) }] }, undefined, 413);
  await api(url + "/versions", { seq: artifact.seq });
  const prefix = `org/${orgId}/project/${roomId}/artifact/`;
  const objects = await env.ARTIFACTS.list({ prefix });
  expect(objects.objects).toHaveLength(1);
  await env.ARTIFACTS.put(objects.objects[0]!.key, "placeholder-damaged");
  await api(url + "/versions/1", undefined, undefined, 503);
  const stub = roomStub(orgId, roomId);
  const hasTable = () =>
    runInDurableObject(
      stub,
      (_, state) =>
        state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name='drafts'").toArray()
          .length,
    );
  expect(await hasTable()).toBe(1);
  await env.DB.prepare("UPDATE rooms SET status='archived',deleted_at_ms=? WHERE id=?")
    .bind(Date.now(), roomId)
    .run();
  await purgeDeletedRooms(env, Date.now() + 31 * 86400000);
  expect((await env.ARTIFACTS.list({ prefix })).objects).toHaveLength(0);
  expect(await hasTable()).toBe(0);
});
