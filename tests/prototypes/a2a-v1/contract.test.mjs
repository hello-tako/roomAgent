/* global fetch */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startDraftFixture } from "./fixture.mjs";
import { localClient } from "./client.mjs";
async function setup(t, options) {
  const peer = await startDraftFixture(options);
  t.after(() => peer.close());
  return { peer, a: localClient(peer.port, peer.alice) };
}
test("default is non-writing, HTTP authentication, exact wire version", async (t) => {
  const { a, peer } = await setup(t);
  await assert.rejects(a.send(randomUUID(), "draft", true), { code: -32004 });
  await assert.rejects(localClient(peer.port, "0".repeat(64)).get(randomUUID()), /HTTP 401/);
  await assert.rejects(localClient(peer.port, peer.alice, "0.3").get(randomUUID()), {
    code: -32009,
  });
  assert.equal(peer.count(), 0);
});
test("default blocking returns completed draft, replay never creates a second artifact", async (t) => {
  const { a, peer } = await setup(t, { enableDrafts: true }),
    msg = randomUUID();
  const { task } = await a.send(msg, "prepare sample draft");
  assert.equal(task.status.state, "TASK_STATE_COMPLETED");
  const artifact = task.artifacts[0];
  assert.match(artifact.artifactId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(artifact.parts, [
    { text: "Draft only: we will review the sample request.", mediaType: "text/plain" },
  ]);
  assert.equal(
    (await a.send(msg, "prepare sample draft")).task.artifacts[0].artifactId,
    artifact.artifactId,
  );
  await assert.rejects(a.send(msg, "different input"), { code: -32602 });
  assert.equal(peer.count(), 1);
  assert.deepEqual(await a.get(task.id), task);
});
test("scope binds org, employee and assignment; unauthorized is indistinguishable from missing", async (t) => {
  const { a, peer } = await setup(t, { enableDrafts: true });
  const id = (await a.send(randomUUID(), "draft", true)).task.id;
  for (const key of [peer.bob, peer.elsewhere, peer.differentAssignment]) {
    const client = localClient(peer.port, key);
    for (const task of [id, randomUUID()]) {
      await assert.rejects(client.get(task), { code: -32001 });
      await assert.rejects(client.subscribe(task), { code: -32001 });
    }
  }
});
test("stream disconnect is not completion; re-subscribe then receive artifact + status, poll canonical result", async (t) => {
  const { a, peer } = await setup(t, { enableDrafts: true }),
    { task } = await a.send(randomUUID(), "draft", true);
  const first = await a.subscribe(task.id);
  assert.equal((await first.next()).task.status.state, "TASK_STATE_WORKING");
  first.disconnect();
  assert.equal((await a.get(task.id)).status.state, "TASK_STATE_WORKING");
  const second = await a.subscribe(task.id);
  assert.equal((await second.next()).task.id, task.id);
  peer.finishDraft(task.id);
  const delta = (await second.next()).artifactUpdate;
  assert.equal(delta.taskId, task.id);
  assert.equal(delta.contextId, task.contextId);
  assert.equal((await second.next()).statusUpdate.status.state, "TASK_STATE_COMPLETED");
  assert.equal(await second.next(), null);
  assert.deepEqual((await a.get(task.id)).artifacts, [delta.artifact]);
  await assert.rejects(a.subscribe(task.id), { code: -32004 });
});
test(
  "a replay cannot turn an in-progress async draft into completion",
  { timeout: 2500 },
  async (t) => {
    const { a, peer } = await setup(t, { enableDrafts: true }),
      messageId = randomUUID();
    const { task } = await a.send(messageId, "draft", true);
    const pending = a.send(messageId, "draft", false);
    await peer.whenReplayIsWaiting();
    const res = await a.get(task.id);
    assert.equal(res.status.state, "TASK_STATE_WORKING");
    assert.equal(peer.count(), 1);
    peer.finishDraft(task.id);
    const replay = await pending;
    assert.equal(replay.task.id, task.id);
    assert.equal(replay.task.status.state, "TASK_STATE_COMPLETED");
  },
);
test("disallows URL parts, push callbacks, arbitrary operations and peer-supplied tenant", async (t) => {
  const { a, peer } = await setup(t, { enableDrafts: true });
  const message = { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text: "draft" }] };
  await assert.rejects(
    a.request("SendMessage", {
      message: { ...message, parts: [{ url: "https://example.invalid" }] },
    }),
    { code: -32005 },
  );
  await assert.rejects(
    a.request("SendMessage", {
      message,
      configuration: { taskPushNotificationConfig: { url: "https://example.invalid" } },
    }),
    { code: -32004 },
  );
  await assert.rejects(a.request("SendMessage", { tenant: "someone-else", message }), {
    code: -32602,
  });
  await assert.rejects(a.request("Publish", {}), { code: -32601 });
  assert.equal(peer.count(), 0);
});

test("the test peer denies browser origins and has no public discovery route", async (t) => {
  const { peer } = await setup(t);
  const local = "http://127.0.0.1:" + peer.port;
  const browser = await fetch(local + "/rpc", {
    method: "POST",
    redirect: "error",
    headers: {
      origin: "https://external.invalid",
      authorization: "Bearer " + peer.alice,
    },
  });
  assert.equal(browser.status, 403);
  const card = await fetch(local + "/.well-known/agent-card.json", { redirect: "error" });
  assert.equal(card.status, 404);
  assert.equal(peer.count(), 0);
});
