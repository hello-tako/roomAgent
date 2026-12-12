import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { provisionLocalCompany } from "../src/product-fixture";
import preview from "./fixtures/mixed-role-preview.json";

type HeadersMap = Record<string, string>;
type ObjectMap = Record<string, unknown>;
type Kind = "coding" | "media" | "support";
type Stored = {
  artifact_id: string;
  version: number;
  sha256: string;
  r2_key: string;
  duplicate: boolean;
};
type Handoff = Pick<Stored, "artifact_id" | "version" | "sha256">;
type Listed = {
  task_id: string;
  work_kind: Kind;
  artifact_expectation: string;
  state: string;
  blocked_by: string[];
  artifact_handoff: (Handoff & { kind: string; approval: string }) | null;
};
const kinds: Kind[] = ["coding", "media", "support"];
const expected: Record<Kind, string> = {
  coding: "reviewed_code",
  media: "approved_media_file",
  support: "support_draft_only",
};
const root = "https://company.local";
const key = (label: string) => "mixed_role_" + label;
const bodyHeaders = { "content-type": "application/json" };
async function tool(name: string, args: ObjectMap, headers: HeadersMap = {}) {
  // SELF runs the actual Worker router in Miniflare; no provider URL or live tokens.
  const resp = await SELF.fetch(root + "/mcp", {
    method: "POST",
    headers: { ...headers, ...bodyHeaders, accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(resp.status, name).toBe(200);
  const rpc = await resp.json<{ result?: { isError?: boolean; structuredContent?: ObjectMap } }>();
  return { error: rpc.result?.isError === true, value: rpc.result?.structuredContent ?? {} };
}
async function issuedEmployee(
  org: string,
  user: HeadersMap,
  id: string,
  displayName: string,
  label: Kind,
  metadataOnly = false,
) {
  const response = await SELF.fetch(root + "/orgs/" + org + "/employees/" + id + "/join-codes", {
    method: "POST",
    headers: {
      ...user,
      ...bodyHeaders,
      "x-idempotency-key": key("join_" + label + (metadataOnly ? "_scoped" : "")),
    },
    body: JSON.stringify({
      scopes: metadataOnly
        ? ["room.read", "task.read"]
        : [
            "room.read",
            "task.read",
            "task.accept",
            "task.create",
            "artifact.read",
            "artifact.create",
          ],
      ttl_seconds: 600,
    }),
  });
  expect(response.status).toBe(201);
  const { code } = await response.json<{ code: string }>();
  const joined = await tool("room_join", {
    join_code: code,
    display_name: displayName,
    client: { name: "synthetic-" + label, version: "1.0.0" },
  });
  expect(joined.error).toBe(false);
  expect(joined.value.employee_id).toBe(id);
  if (typeof joined.value.bearer !== "string") throw Error("Session not issued"); // never print session material
  return { authorization: "Bearer " + joined.value.bearer, "x-employee-id": id };
}
const content = (s: string) => new TextEncoder().encode(s);
async function checksum(bytes: Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function pinned(ref: Handoff): Handoff {
  return { artifact_id: ref.artifact_id, version: ref.version, sha256: ref.sha256 };
}

afterEach(() => vi.restoreAllMocks());
it("coordinates code, media and support in one room; only reviewed, pinned artifacts release each dependency", async () => {
  const outbound = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("External network is disabled in the synthetic handoff bench."));
  const fixture = await provisionLocalCompany(env),
    org = fixture.organization.id;
  const room = fixture.rooms[0]!,
    other = fixture.rooms[1]!,
    base = root + "/orgs/" + org;
  const user = { authorization: "Bearer " + fixture.human.token };
  const agents = fixture.employees.filter(
    (e) =>
      e.role === "employee" && room.member_ids.includes(e.id) && !other.member_ids.includes(e.id),
  );
  expect(new Set(agents.map((e) => e.id)).size).toBe(3);
  const issue = (role: Kind, i: number) =>
    issuedEmployee(org, user, agents[i]!.id, agents[i]!.display_name, role);
  const [codeSession, mediaSession, supportSession] = await Promise.all([
    issue("coding", 0),
    issue("media", 1),
    issue("support", 2),
  ]);
  const identities: Record<Kind, HeadersMap> = {
    coding: codeSession,
    media: mediaSession,
    support: supportSession,
  };
  const node = (k: Kind, depends_on: Kind[]) => ({
    key: k,
    title: "Fixture: " + k,
    objective: "Produce only the assigned private draft for the synthetic export issue.",
    work_kind: k,
    depends_on,
    suggested_paths: [],
  });
  // Coding and media can proceed independently; the customer-facing draft joins both branches.
  const planArgs = {
    room_id: room.id,
    idempotency_key: key("plan"),
    tasks: [node("support", ["coding", "media"]), node("media", []), node("coding", [])],
  };
  const plan = await tool("task_plan", planArgs, identities.coding);
  expect(plan.error).toBe(false);
  expect((await tool("task_plan", planArgs, identities.coding)).value).toEqual(plan.value);
  const tasks = Object.fromEntries(
    (plan.value.tasks as Array<{ key: Kind; id: string }>).map((n) => [n.key, n.id]),
  ) as Record<Kind, string>;
  expect(new Set(Object.values(tasks)).size).toBe(3);
  const list = async (who: Kind, ready = false) => {
    const r = await tool("task_list", { room_id: room.id, ready, limit: 50 }, identities[who]);
    expect(r.error).toBe(false);
    return r.value.tasks as Listed[];
  };
  const listRow = async (kind: Kind) =>
    (await list("support")).find((r) => r.task_id === tasks[kind])!;
  const claim = (k: Kind, suffix = "") =>
    tool(
      "task_claim",
      { task_id: tasks[k], idempotency_key: key("claim_" + k + suffix) },
      identities[k],
    );
  const command = (k: Kind, op: string, headers: HeadersMap, suffix = "", data: ObjectMap = {}) =>
    SELF.fetch(base + "/tasks/" + tasks[k] + "/commands", {
      method: "POST",
      headers: { ...headers, ...bodyHeaders, "x-idempotency-key": key(op + "_" + k + suffix) },
      body: JSON.stringify({ command: op, ...data }),
    });
  const start = async (k: Kind) => {
    expect((await claim(k)).value.state).toBe("DELIVERED");
    for (const op of ["ack", "start"])
      expect((await command(k, op, identities[k])).ok, k + ":" + op).toBe(true);
  };
  expect((await list("support", true)).map((t) => t.task_id).sort()).toEqual(
    [tasks.coding, tasks.media].sort(),
  );
  expect((await claim("support", "_too_early")).error).toBe(true);
  await Promise.all([start("coding"), start("media")]);
  expect((await listRow("coding")).state).toBe("WORKING");
  expect((await listRow("media")).state).toBe("WORKING");
  const artifact = {
    coding: {
      name: "export-label.ts",
      mime: "text/plain",
      bytes: content('export const exportLabel = "Download";\n'),
    },
    media: {
      name: preview.name,
      mime: "video/mp4",
      bytes: Uint8Array.from(atob(preview.base64), (c) => c.charCodeAt(0)),
    },
    support: {
      name: "reply-draft.md",
      mime: "text/markdown",
      bytes: content(
        "Internal draft only: the export label is corrected. Review the preview before replying.\n",
      ),
    },
  };
  expect(await checksum(artifact.media.bytes)).toBe(preview.sha256);
  const put = (k: Kind, toRoom = room.id, suffix = "") =>
    SELF.fetch(base + "/rooms/" + toRoom + "/artifacts", {
      method: "POST",
      headers: {
        ...identities[k],
        "content-type": artifact[k].mime,
        "x-task-id": tasks[k],
        "x-filename": artifact[k].name,
        "x-idempotency-key": key("file_" + k + suffix),
      },
      body: artifact[k].bytes,
    });
  const submit = (k: Kind, ref: Handoff, suffix = "") =>
    tool(
      "artifact_submit",
      {
        task_id: tasks[k],
        kind: "file",
        artifact_id: ref.artifact_id,
        version: ref.version,
        summary: "Synthetic " + k + " output; no external delivery.",
        idempotency_key: key("submit_" + k + suffix),
      },
      identities[k],
    );
  const publishDraft = async (k: Kind) => {
    const first = await put(k);
    expect(first.status, k + " upload").toBe(201);
    const stored = await first.json<Stored>();
    expect(stored.sha256).toBe(await checksum(artifact[k].bytes));
    expect(stored.version).toBe(1);
    const again = await (await put(k)).json<Stored>();
    expect(pinned(again)).toEqual(pinned(stored));
    expect(again.duplicate).toBe(true);
    // Proves the submitted bytes exist in the local bucket, not just a metadata row.
    const blob = await env.ARTIFACTS.get(stored.r2_key);
    expect(blob).not.toBeNull();
    expect(await checksum(new Uint8Array(await blob!.arrayBuffer()))).toBe(stored.sha256);
    const sent = await submit(k, stored);
    expect(sent.error, k + " submit").toBe(false);
    expect(sent.value.artifact_id).toBe(stored.artifact_id);
    const replay = await submit(k, stored);
    expect(replay.error).toBe(false);
    expect(replay.value.artifact_id).toBe(stored.artifact_id);
    return pinned(stored);
  };
  const approved = async (k: Kind, ref: Handoff) => {
    const ok = await command(k, "approve", user, "_real", { expected_handoff: ref });
    expect(ok.ok, k + " human approval").toBe(true);
    expect((await command(k, "approve", user, "_real", { expected_handoff: ref })).ok).toBe(true);
    expect((await command(k, "complete", user)).ok).toBe(true);
  };
  const coding = await publishDraft("coding");
  const wrongRole = await submit("media", coding, "_wrong_role");
  expect(wrongRole.error).toBe(true);
  expect((await listRow("media")).state).toBe("WORKING");
  const media = await publishDraft("media");
  const hidden = await tool("task_list", { room_id: other.id }, identities.media);
  expect(hidden.error).toBe(true);
  expect(hidden.value).not.toHaveProperty("tasks");
  const wrongRoom = await put("media", other.id, "_foreign");
  expect([403, 404]).toContain(wrongRoom.status);
  // A task's completion is not permission to share an arbitrary file, destination, or version.
  for (const k of kinds) {
    const row = await listRow(k);
    expect(row).toMatchObject({ work_kind: k, artifact_expectation: expected[k] });
  }
  expect((await listRow("coding")).artifact_handoff).toMatchObject({
    ...coding,
    kind: "file",
    approval: "pending",
  });
  expect((await listRow("media")).artifact_handoff).toMatchObject({
    ...media,
    kind: "file",
    approval: "pending",
  });
  expect((await listRow("support")).artifact_handoff).toBeNull();
  expect((await command("media", "approve", user, "_missing_ref")).ok).toBe(false);
  const self = await command("coding", "approve", identities.coding, "_self", {
    expected_handoff: coding,
  });
  expect(self.status).toBe(403);
  const stale = await command("media", "approve", user, "_stale", {
    expected_handoff: { ...media, version: media.version + 1 },
  });
  expect(stale.ok).toBe(false);
  expect((await listRow("media")).artifact_handoff?.approval).toBe("pending");
  await approved("coding", coding);
  expect((await listRow("support")).blocked_by).toEqual([tasks.media]);
  expect((await claim("support", "_one_parent")).error).toBe(true);
  await approved("media", media);
  expect((await list("support", true)).map((x) => x.task_id)).toContain(tasks.support);
  await start("support");
  const support = await publishDraft("support");
  await approved("support", support);
  const final = await list("coding");
  for (const [k, ref] of [
    ["coding", coding],
    ["media", media],
    ["support", support],
  ] as const) {
    const row = final.find((t) => t.task_id === tasks[k]);
    expect(row).toMatchObject({
      state: "COMPLETED",
      work_kind: k,
      artifact_expectation: expected[k],
      artifact_handoff: { ...ref, kind: "file", approval: "approved" },
    });
    const owner = await env.DB.prepare(
      "SELECT creator_id FROM artifacts WHERE id=? AND task_id=? AND room_id=? AND org_id=?",
    )
      .bind(ref.artifact_id, tasks[k], room.id, org)
      .first("creator_id");
    expect(owner).toBe(identities[k]["x-employee-id"]);
  }
  const limited = await issuedEmployee(
    org,
    user,
    agents[2]!.id,
    agents[2]!.display_name,
    "support",
    true,
  );
  const minimal = await tool("task_list", { room_id: room.id, limit: 50 }, limited);
  expect(minimal.error).toBe(false);
  const minimalRows = minimal.value.tasks as Listed[];
  expect(minimalRows).toHaveLength(3);
  expect(minimalRows.every((r) => r.artifact_handoff === null)).toBe(true);
  expect(outbound).not.toHaveBeenCalled();
  // A support output is private file evidence. The scenario needs no recipients,
  // publication endpoint, arbitrary callback, third-party renderer, or send adapter.
  expect(
    (await env.ARTIFACTS.list({ prefix: "org/" + org + "/project/" + room.id + "/artifact/" }))
      .objects,
  ).toHaveLength(3);
  const changed = await command("coding", "approve", user, "_real", {
    expected_handoff: { ...coding, version: coding.version + 1 },
  });
  expect(changed.ok, "same approval key cannot acknowledge changed version").toBe(false);
}, 60000);
