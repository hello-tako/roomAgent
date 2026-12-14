import { artifactObjectKey, type FileRef } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, openBrowserSession, organizationStub } from "./helpers";

type Auth = { token: string; employeeId?: string };
type Draft = { id: string; seq: number; regions: { id: string; text: string }[] };
const base = "/ops/artifacts";

it("keeps approved design snapshots and boards readable after image and attachment deletion", async () => {
  const { store, org } = await createStudio("Poster studio");
  const orgId = org.id;
  const owner = { orgId, actorType: "human" as const, actorId: org.createdByUserId };
  const stub = organizationStub(orgId);
  const human = { token: (await stub.issueHumanSession({ ...owner, ttlSeconds: 600 })).token! };
  const room = await store.createRoom(orgId, { name: "Posters", departmentId: null });
  const sibling = await store.createRoom(orgId, { name: "Other", departmentId: null });
  async function member(name: string, role: string, scope: string) {
    const employeeId = (await hire(store, orgId, name)).id;
    await stub.adoptEmployee({ ...owner, employeeId });
    await stub.assignRole({
      ...owner,
      employeeId,
      roleId: (await store.getRoleByCode(orgId, role))!.id,
    });
    await store.addRoomMember(orgId, room.id, employeeId);
    const { token } = await openBrowserSession(org, employeeId, ["artifact.read", scope]);
    return { token, employeeId };
  }
  const first = await member("Artist A", "employee", "artifact.create");
  const second = await member("Artist B", "employee", "artifact.create");
  const reviewer = await member("Reviewer", "manager", "artifact.review");

  async function request(path: string, auth: Auth, init?: RequestInit, roomId = room.id) {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${auth.token}`);
    if (auth.employeeId) headers.set("x-employee-id", auth.employeeId);
    return worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgId}/rooms/${roomId}${path}`, {
        ...init,
        headers,
      }),
      env,
    );
  }
  async function api<T = unknown>(path: string, auth: Auth, body?: unknown, status = 200) {
    const response = await request(
      path,
      auth,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    const json = await response.json<T>();
    expect(response.status, `${path}: ${JSON.stringify(json)}`).toBe(status);
    return json;
  }
  async function upload(auth: Auth, filename: string, roomId = room.id): Promise<FileRef> {
    const png = filename.endsWith(".png");
    const response = await request(
      "/artifacts",
      auth,
      {
        method: "POST",
        headers: {
          "content-type": png ? "image/png" : "text/plain",
          "x-filename": filename,
          "x-idempotency-key": crypto.randomUUID(),
        },
        body: png
          ? Uint8Array.from(
              atob(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              ),
              (c) => c.charCodeAt(0),
            )
          : "Poster brief",
      },
      roomId,
    );
    expect(response.status).toBe(201);
    const { artifact_id, version } = await response.json<FileRef>();
    return { artifact_id, version };
  }
  const image = await upload(first, "night.png");
  const other = await upload(second, "day.png");
  const brief = await upload(human, "brief.txt");
  const cards = [image, other].map((ref) => ({
    image: ref,
    option: "Study",
    attachments: [brief],
    comments: [{ image: ref, x: 0.1, y: 0.5, text: "Title here" }],
  }));
  async function create(options: typeof cards) {
    const { artifact } = await api<{ artifact: Draft }>(base, human, {
      type: "design",
      title: "Poster",
      regions: options.map((card) => ({ text: JSON.stringify(card) })),
    });
    return artifact;
  }
  let draft = await create(cards);
  const path = `${base}/${draft.id}`;
  for (const [i, author] of [first, second].entries()) {
    const { id: region_id, text: before } = draft.regions[i]!;
    const { lease } = await api<{ lease: { generation: number } }>(`${path}/lease`, author, {
      region_id,
    });
    const { proposal } = await api<{ proposal: { id: string } }>(`${path}/proposals`, author, {
      region_id,
      generation: lease.generation,
      before,
      after: JSON.stringify({ ...cards[i], option: i ? "Day" : "Night" }),
    });
    draft = (
      await api<{ artifact: Draft }>(`${path}/proposals/${proposal.id}/decision`, human, {
        decision: "accept",
      })
    ).artifact;
  }
  const revision = `${path}/versions/1`;
  const { version } = await api<{ version: { sha256: string } }>(`${path}/versions`, first, {
    seq: draft.seq,
  });
  await api(`${revision}/review`, reviewer, { verdict: "PASS" });
  await api(`${revision}/approve`, human, { sha256: version.sha256 });
  const approved = await api<{ version: object; cards: typeof cards }>(revision, human);
  expect(approved.version).toMatchObject({
    actor_id: first.employeeId,
    reviewed_by: reviewer.employeeId,
    approved_by: owner.actorId,
    sha256: version.sha256,
  });
  expect(approved.cards).toMatchObject([
    { image: { creator_id: first.employeeId }, attachments: [{ filename: "brief.txt" }] },
    { image: { creator_id: second.employeeId } },
  ]);

  const wrongMedia = await create([{ ...cards[0]!, image: brief, comments: [] }]);
  expect(
    await api(`${base}/${wrongMedia.id}/versions`, first, { seq: wrongMedia.seq }, 400),
  ).toMatchObject({ error: { code: "IMAGE_REQUIRED" } });
  const pending = await create(cards);
  const pendingVersions = `${base}/${pending.id}/versions`;
  await api(pendingVersions, first, { seq: pending.seq });
  await api(`${pendingVersions}/1/review`, reviewer, { verdict: "PASS" });
  const remove = (ref: FileRef) =>
    env.ARTIFACTS.delete(artifactObjectKey(orgId, room.id, ref.artifact_id, ref.version));
  async function verify(expected: object[]) {
    expect(await api(revision, human)).toEqual({ ...approved, cards: expected });
    expect(await api(`${revision}/board`, second)).toEqual({
      title: "Poster",
      version: approved.version,
      cards: expected,
    });
  }
  await remove(brief);
  const missingBrief = approved.cards.map((card) => ({
    ...card,
    attachments: [{ ...brief, missing: true }],
  }));
  await verify(missingBrief);
  await remove(image);
  await verify([{ ...missingBrief[0], image: { ...image, missing: true } }, missingBrief[1]!]);

  for (const suffix of ["", "/board"]) {
    await api(`${pendingVersions}/1${suffix}`, human, undefined, 404);
    expect((await request(`${revision}${suffix}`, human, undefined, sibling.id)).status).toBe(404);
  }
  const foreign = await upload(human, "foreign.txt", sibling.id);
  const live = cards[1]!;
  for (const card of [
    { ...live, attachments: [foreign] },
    live,
    { ...cards[0]!, attachments: [] },
  ]) {
    const invalid = await create([card]);
    expect(
      await api(`${base}/${invalid.id}/versions`, first, { seq: invalid.seq }, 404),
    ).toMatchObject({
      error: { code: "FILE_NOT_FOUND" },
    });
  }
});
