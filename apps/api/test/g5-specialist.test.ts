import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  contentPlaybook,
  designPlaybook,
  screenwritingPlaybook,
  type SpecialistTeam,
} from "../../../packages/agent-client/src/specialist-playbooks";
import worker from "../src/index";
import { createStudio, hire, openBrowserSession, organizationStub } from "./helpers";

const base = "/ops/artifacts";
const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const disabled = Object.create(env, { V7_GATEWAY_ENABLED: { value: "0" } }) as Env;
async function setup() {
  const { store, org } = await createStudio("placeholder-studio");
  const orgId = org.id;
  const owner = { orgId, actorType: "human" as const, actorId: org.createdByUserId };
  const stub = organizationStub(orgId);
  const room = async () =>
    (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null })).id;
  const roomId = await room();
  const token = (await stub.issueHumanSession({ ...owner, ttlSeconds: 600 })).token!;
  function transport(
    bearer = token,
    id?: string,
    target = roomId,
    bindings: Env = env,
  ): SpecialistTeam["human"] {
    return async (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${bearer}`);
      if (id) headers.set("x-employee-id", id);
      return worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${orgId}/rooms/${target}${path}`, {
          ...init,
          headers,
        }),
        bindings,
      );
    };
  }
  async function agent(role: string, joined = true) {
    const employeeId = (await hire(store, orgId, `placeholder-${role}`)).id;
    await stub.adoptEmployee({ ...owner, employeeId });
    await stub.assignRole({
      ...owner,
      employeeId,
      roleId: (await store.getRoleByCode(orgId, role))!.id,
    });
    if (joined) await store.addRoomMember(orgId, roomId, employeeId);
    const scopes = ["artifact.read", "artifact.create"];
    if (role === "manager") scopes.push("artifact.review");
    const session = await openBrowserSession(org, employeeId, scopes);
    return { id: employeeId, send: transport(session.token, employeeId) };
  }
  const a = await agent("employee"),
    b = await agent("manager");
  const human = transport();
  const team: SpecialistTeam = {
    human,
    author: a.send,
    reviewer: b.send,
    confirm: async (snapshot) => {
      expect(snapshot.version).toMatchObject({
        actor_id: a.id,
        review: "PASS",
        reviewed_by: b.id,
        approved_by: null,
      });
      return true;
    },
  };
  async function history(id: string) {
    const res = await human(`${base}/${id}`);
    const { artifact } = await res.json<{
      artifact: { proposals: { actor_id: string; status: string }[] };
    }>();
    expect(artifact).toMatchObject({
      canonical_version: 1,
      approved_version: 1,
      versions: [{ approved_by: owner.actorId }],
    });
    expect(artifact.proposals.map((p) => p.actor_id).sort()).toEqual([a.id, b.id].sort());
    expect(artifact.proposals.every((p) => p.status === "accepted")).toBe(true);
  }
  return { team, human, history, a, b, roomId, agent, transport, room };
}

it("exports both agents’ scenes as Fountain only after human approval", async () => {
  const { team, human, history } = await setup();
  const confirm = team.confirm;
  team.confirm = async (snapshot) => {
    const { artifacts } = await (await human(base)).json<{ artifacts: { id: string }[] }>();
    expect((await human(`${base}/${artifacts[0]!.id}/versions/1/fountain`)).status).toBe(409);
    return confirm(snapshot);
  };
  const run = await screenwritingPlaybook(team);
  await history(run.artifactId);
  expect(run.script).toContain("Title: Two lanterns\n\nINT. BOATHOUSE - NIGHT");
  expect(run.script).toContain("@LAN\nCòn ai bên kia không?\n\nEXT. RIVER - DAWN");
  expect(run.script).toContain("@MINH\nTôi ở đây.");
  expect((await human(`${run.revision}/board`)).status).toBe(404);
});

it("resolves both agents’ design options, versioned image pins and brief from the room", async () => {
  const { team, history, a, b, human, room, transport } = await setup();
  const run = await designPlaybook(team);
  await history(run.artifactId);
  for (const [i, creator] of [a.id, b.id].entries()) {
    const card = run.board.cards[i] as { image: { artifact_id: string; version: number } };
    expect(card).toMatchObject({
      image: { creator_type: "employee", creator_id: creator, media_type: "image/png", version: 1 },
      attachments: [{ filename: "brief.txt", media_type: "text/plain" }],
      figma_url: expect.stringContaining("https://www.figma.com/design/"),
      comments: [{ image: { artifact_id: card.image.artifact_id, version: 1 }, y: 0.42 }],
    });
  }
  const body = {
    title: "placeholder-board",
    type: "design",
    regions: run.regions.map(({ text }) => ({ text })),
  };
  const other = transport(undefined, undefined, await room());
  const foreign = await setup();
  for (const send of [other, foreign.human]) {
    const { artifact } = await (
      await send(base, post(body))
    ).json<{ artifact: { id: string; seq: number } }>();
    const submission = await send(`${base}/${artifact.id}/versions`, post({ seq: artifact.seq }));
    expect(submission.status).toBe(404);
    expect(await submission.json()).toMatchObject({ error: { code: "FILE_NOT_FOUND" } });
  }
  const first = JSON.parse(body.regions[0]!.text);
  const invalid = async (change: object) =>
    human(base, post({ ...body, regions: [{ text: JSON.stringify({ ...first, ...change }) }] }));
  expect(
    (await invalid({ figma_url: "https://www.figma.com.placeholder.test/design/x" })).status,
  ).toBe(400);
  expect((await invalid({ comments: [{ ...first.comments[0], x: 1.1 }] })).status).toBe(400);
  expect((await invalid({ image: { ...first.image, version: 2 } })).status).toBe(400);
});

it("publishes only the approved calendar bytes, once per post and channel", async () => {
  const { team, human, history, a } = await setup();
  const confirm = team.confirm;
  team.confirm = async (snapshot) => {
    const { artifacts } = await (await human(base)).json<{ artifacts: { id: string }[] }>();
    const path = `${base}/${artifacts[0]!.id}/versions/1`;
    expect(await (await human(`${path}/calendar`)).json()).toMatchObject({
      posts: [{ status: "draft" }, { status: "draft" }],
    });
    const data = post({ sha256: snapshot.version.sha256, region_id: snapshot.regions[0]!.id });
    expect((await human(`${path}/publish`, data)).status).toBe(409);
    return confirm(snapshot);
  };
  const run = await contentPlaybook(team);
  await history(run.artifactId);
  expect(run.calendar).toMatchObject({
    destination: "local",
    posts: [
      { channel: "newsletter", status: "published" },
      { channel: "community", status: "published" },
    ],
  });
  const url = `${run.revision}/publish`,
    body = { sha256: run.version.sha256, region_id: run.regions[0]!.id };
  expect((await a.send(url, post(body))).status).toBe(403);
  expect((await human(url, post({ ...body, sha256: "0".repeat(64) }))).status).toBe(409);
  expect((await human(url, post({ ...body, channel: "other" }))).status).toBe(400);
  const receipts = await Promise.all([1, 2].map(async () => (await human(url, post(body))).json()));
  expect(receipts[0]).toEqual(receipts[1]);
  expect(receipts[0]).toMatchObject({
    publication: { channel: "newsletter", region_id: body.region_id },
  });
  const filtered = await human(`${run.revision}/calendar?channel=community`);
  expect((await filtered.json<{ posts: unknown[] }>()).posts).toEqual([run.calendar.posts[1]]);
});

it("keeps future posts pending and invalidates publication when an accepted edit changes the draft", async () => {
  const { team, human, a, b } = await setup();
  const makePost = (scheduled_at: string) => ({
    text: JSON.stringify({ channel: "community", scheduled_at, body: "Premiere at dusk." }),
  });
  const create = (regions: { text: string }[]) =>
    human(base, post({ type: "content", title: "placeholder-calendar", regions }));
  expect((await create([makePost("2026-02-30T01:00:00Z")])).status).toBe(400);
  const res = await create([makePost("2099-12-31T00:00:00Z"), makePost("2020-01-01T00:00:00Z")]);
  const { artifact } = await res.json<{
    artifact: { id: string; seq: number; regions: { id: string; text: string }[] };
  }>();
  const path = `${base}/${artifact.id}`;
  const send = async (agent: SpecialistTeam["human"], route: string, body: unknown) => {
    const result = await agent(path + route, post(body));
    expect(result.status).toBe(200);
    return result;
  };
  const submit = await send(a.send, "/versions", { seq: artifact.seq });
  const {
    version: { sha256 },
  } = await submit.json<{ version: { sha256: string } }>();
  await send(b.send, "/versions/1/review", { verdict: "PASS" });
  await send(team.human, "/versions/1/approve", { sha256 });
  const publish = (region_id: string) =>
    human(path + "/versions/1/publish", post({ sha256, region_id }));
  const future = await publish(artifact.regions[0]!.id);
  expect(future.status).toBe(409);
  expect(await future.json()).toMatchObject({ error: { code: "NOT_DUE" } });
  const { id: region_id, text: before } = artifact.regions[1]!;
  const lease = await send(a.send, "/lease", { region_id });
  const {
    lease: { generation },
  } = await lease.json<{ lease: { generation: number } }>();
  const proposal = await send(a.send, "/proposals", {
    region_id,
    generation,
    before,
    after: before.replace("dusk", "dawn"),
  });
  const {
    proposal: { id },
  } = await proposal.json<{ proposal: { id: string } }>();
  await send(human, `/proposals/${id}/decision`, { decision: "accept" });
  const stale = await publish(region_id);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: "STALE_DRAFT" } });
  const original = await human(path + "/versions/1/calendar");
  expect(await original.json()).toMatchObject({
    posts: [{ body: "Premiere at dusk.", status: "approved" }, { status: "approved" }],
  });
});

it("denies all specialist routes to other organizations, nonmembers, and when disabled", async () => {
  const { team, roomId, agent, transport } = await setup();
  const foreign = await setup();
  const otherOrg = foreign.transport(undefined, undefined, roomId);
  const outsider = (await agent("manager", false)).send;
  const off = transport(undefined, undefined, roomId, disabled);
  const run = await contentPlaybook(team);
  const board = await designPlaybook(team);
  const script = await screenwritingPlaybook(team);
  const paths = {
    board: board.revision,
    fountain: script.revision,
    calendar: run.revision,
    publish: run.revision,
  };
  for (const [action, revision] of Object.entries(paths)) {
    const url = `${revision}/${action}`;
    const body =
      action === "publish"
        ? post({ region_id: run.regions[0]!.id, sha256: run.version.sha256 })
        : undefined;
    expect((await otherOrg(url, body)).status).toBe(404);
    expect((await outsider(url, body)).status).toBe(403);
    expect((await off(url, body)).status).toBe(404);
  }
  expect((await off(base)).status).toBe(404);
});
