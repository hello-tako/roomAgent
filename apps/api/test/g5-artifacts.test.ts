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
