import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAllTaskDetails, listRoomEvents, onUnauthorized } from "../api/kumiro";
import {
  addRoomReaction,
  createTaskComment,
  deleteTaskComment,
  listRoomMessagesPage,
  listRoomReactions,
  listRoomReadReceipts,
  listTaskComments,
  postRoomTyping,
  putRoomReadReceipt,
  removeRoomReaction,
  searchRoomMessages,
  type TaskComment,
} from "../api/room-chat";
import { clearSession, saveSession } from "../api/session";
import { PendingApprovalCard } from "../console/room/PendingApprovalCard";
import {
  parseRoomSocketFrame,
  useRoomSocket,
  type RoomEphemeralEvent,
  type RoomSocketStatus,
} from "../console/useRoomSocket";
import { mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_test_m2";
const ROOM_ID = "room_test_m2";
const TASK_ID = "task_test_m2";
const TEST_TOKEN = ["session", "tok", "fixture"].join("-");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function seedSession() {
  saveSession({
    orgId: ORG_ID,
    token: TEST_TOKEN,
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [],
    user: {
      id: "usr_test_1",
      display_name: "Test Operator",
      email: "operator@team.example",
      provider: "github",
    },
  });
}

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = FakeWebSocket.OPEN;
  sent: string[] = [];
  closed = false;
  throwOnSend = false;

  constructor(
    public url: string,
    private readonly registry: FakeWebSocket[],
  ) {
    super();
    this.registry.push(this);
  }

  send(data: string) {
    if (this.throwOnSend) {
      throw new Error("socket send failed");
    }
    this.sent.push(data);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

describe("listAllTaskDetails and listRoomEvents", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    seedSession();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it("batches 50 hydrated tasks into a single GET /tasks?include=artifacts,approvals,details request", async () => {
    const items = Array.from({ length: 50 }, (_, idx) => ({
      id: `task_${String(idx + 1).padStart(2, "0")}`,
      title: `Task ${idx + 1}`,
      objective: `Objective ${idx + 1}`,
      state: idx === 0 ? "REVIEW" : "WORKING",
      creator_type: "human",
      creator_id: "usr_test_1",
      assignee_id: "emp_1",
      room_id: ROOM_ID,
      completion_policy: "ARTIFACT_APPROVED",
      handoff_count: 1,
      human_review_required: 1,
      pause_reason: null,
      created_at: "2026-12-17T00:00:00Z",
      updated_at: "2026-12-17T01:00:00Z",
      ...(idx === 0
        ? {
            work_kind: "coding" as const,
            typed_handoff_required: true,
            artifact_expectation: "reviewed_code" as const,
            artifact_handoff: {
              artifact_id: "art_01",
              version: 2,
              sha256: "a".repeat(64),
              kind: "github_pr" as const,
              approval: "pending" as const,
            },
          }
        : {}),
      artifacts: [
        {
          id: `art_${String(idx + 1).padStart(2, "0")}`,
          canonical_version: 1,
          creator_type: "employee",
          creator_id: "emp_1",
          sha256: "b".repeat(64),
          media_type: "text/x-diff",
          size: 120,
          filename: "change.patch",
          github_repo_full_name: "kumiro/demo",
          github_pr_number: idx + 1,
          github_head_sha: "c".repeat(40),
          github_ci_state: "success" as const,
          github_review_state: "APPROVED",
          github_mergeable: 1,
          github_lease_check: "ok" as const,
          github_violation_paths_json: null,
        },
      ],
      approvals:
        idx === 0
          ? [
              {
                id: "aprv_01",
                artifact_id: "art_01",
                artifact_version: 1,
                kind: "human",
                actor_type: "human",
                actor_id: "usr_test_1",
                decision: "approved",
                reason: "Looks good",
                created_at: "2026-12-17T01:05:00Z",
              },
            ]
          : [],
    }));
    fetchSpy.mockResolvedValueOnce(jsonResponse({ items, next_cursor: null }));

    const result = await listAllTaskDetails(ORG_ID);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`/orgs/${ORG_ID}/tasks?limit=50&include=artifacts,approvals,details`);
    expect(init.credentials).toBe("include");
    expect(result).toHaveLength(50);
    expect(result[0]?.task.id).toBe("task_01");
    expect(result[0]?.task.artifact_handoff?.artifact_id).toBe("art_01");
    expect(result[0]?.artifacts).toHaveLength(1);
    expect(result[0]?.approvals).toHaveLength(1);
    expect(result[0]?.dependencies).toEqual([]);
    expect(result[0]?.reviews).toEqual([]);
    expect(result[49]?.task.id).toBe("task_50");
  });

  it("falls back to getTask only when a legacy item omits artifacts", async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            { id: "task_hydrated", title: "Hydrated", state: "OPEN", artifacts: [], approvals: [] },
            { id: "task_legacy", title: "Legacy", state: "REVIEW" },
          ],
          next_cursor: null,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          task: {
            id: "task_legacy",
            title: "Legacy",
            objective: "",
            state: "REVIEW",
            creator_type: "human",
            creator_id: "usr_test_1",
            assignee_id: null,
            room_id: ROOM_ID,
            completion_policy: "ARTIFACT_APPROVED",
            handoff_count: 0,
            human_review_required: 0,
            pause_reason: null,
            created_at: "",
            updated_at: "",
          },
          dependencies: [],
          artifacts: [{ id: "art_legacy", canonical_version: 1, github_pr_number: 7 }],
          reviews: [],
          approvals: [],
        }),
      );

    const result = await listAllTaskDetails(ORG_ID);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1]?.[0])).toContain(`/orgs/${ORG_ID}/tasks/task_legacy`);
    expect(result.map((d) => d.task.id)).toEqual(["task_hydrated", "task_legacy"]);
    expect(result[1]?.artifacts[0]?.id).toBe("art_legacy");
  });

  it("supports forward afterSeq and backward before pagination in listRoomEvents", async () => {
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse({
          head_seq: 10,
          events: [{ event_id: "evt_6", seq: 6, type: "room.message", data: { body: "hi" } }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          head_seq: 50,
          has_more: true,
          events: [{ event_id: "evt_20", seq: 20, type: "room.message", data: { body: "old" } }],
        }),
      );

    const forward = await listRoomEvents(ORG_ID, ROOM_ID, 5);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
      `/orgs/${ORG_ID}/rooms/${ROOM_ID}/events?after=5`,
    );
    expect(forward.has_more).toBe(false);
    expect(forward.events[0]?.body).toBe("hi");

    const backward = await listRoomEvents(ORG_ID, ROOM_ID, 0, { before: 40, limit: 25 });
    const backUrl = String(fetchSpy.mock.calls[1]?.[0]);
    expect(backUrl).toContain("before=40");
    expect(backUrl).toContain("limit=25");
    expect(backUrl).not.toContain("after=");
    expect(backward.has_more).toBe(true);
    expect(backward.events[0]?.seq).toBe(20);
  });
});

describe("api/room-chat wrappers", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    seedSession();
    vi.stubGlobal("document", { cookie: "__Host-kumiro_csrf=csrf-token-val" });
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it("calls all room-chat endpoints with matching paths, params, methods, credentials, and bodies", async () => {
    const sampleComment: TaskComment = {
      id: "tcmt_" + "a".repeat(32),
      org_id: ORG_ID,
      room_id: ROOM_ID,
      task_id: TASK_ID,
      actor_type: "human",
      actor_id: "usr_test_1",
      actor_name: "Test Operator",
      body: "Ship it",
      created_at: "2026-12-17T02:00:00Z",
    };

    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ items: [], query: "deploy fix" }))
      .mockResolvedValueOnce(
        jsonResponse({
          room_id: ROOM_ID,
          head_seq: 30,
          has_more: true,
          events: [{ event_id: "evt_11", seq: 11, type: "room.message", data: { body: "hello" } }],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [] }))
      .mockResolvedValueOnce(jsonResponse({ items: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, seq: 11, emoji: "👍" }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, seq: 11, emoji: "👍" }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, room_id: ROOM_ID, user_id: "usr_test_1", last_read_seq: 11 }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, throttled: false }))
      .mockResolvedValueOnce(jsonResponse({ items: [sampleComment], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse({ comment: sampleComment }, 201))
      .mockResolvedValueOnce(jsonResponse({ ok: true, id: sampleComment.id }));

    await searchRoomMessages(ORG_ID, ROOM_ID, "deploy fix", 15);
    const page = await listRoomMessagesPage(ORG_ID, ROOM_ID, { before: 12, limit: 10 });
    expect(page.has_more).toBe(true);
    expect(page.events[0]?.body).toBe("hello");

    expect(await listRoomReactions(ORG_ID, ROOM_ID, { seqs: [] })).toEqual({ items: [] });
    await listRoomReactions(ORG_ID, ROOM_ID, { seqs: [1, 2, 11] });
    await listRoomReactions(ORG_ID, ROOM_ID, { sinceSeq: 5, limit: 50 });
    await addRoomReaction(ORG_ID, ROOM_ID, 11, "👍");
    await removeRoomReaction(ORG_ID, ROOM_ID, 11, "👍");
    await putRoomReadReceipt(ORG_ID, ROOM_ID, 11);
    await listRoomReadReceipts(ORG_ID, ROOM_ID);
    await postRoomTyping(ORG_ID, ROOM_ID, true);
    await listTaskComments(ORG_ID, TASK_ID, { limit: 20, cursor: sampleComment.id });
    const created = await createTaskComment(ORG_ID, TASK_ID, "Ship it");
    expect(created.comment.id).toBe(sampleComment.id);
    await deleteTaskComment(ORG_ID, TASK_ID, sampleComment.id);

    expect(fetchSpy).toHaveBeenCalledTimes(12);
    const calls = fetchSpy.mock.calls.map(([u, init]) => ({
      url: String(u),
      method: (init as RequestInit).method,
      credentials: (init as RequestInit).credentials,
      headers: (init as RequestInit).headers as Record<string, string>,
      body: (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : undefined,
    }));

    expect(calls.every((c) => c.credentials === "include")).toBe(true);
    expect(calls[0]?.url).toContain(`/rooms/${ROOM_ID}/messages/search?q=deploy+fix&limit=15`);
    expect(calls[1]?.url).toContain(`/rooms/${ROOM_ID}/messages?before=12&limit=10`);
    expect(calls[2]?.url).toContain(`/rooms/${ROOM_ID}/reactions?seqs=1,2,11`);
    expect(calls[3]?.url).toContain(`/rooms/${ROOM_ID}/reactions?since_seq=5&limit=50`);
    expect(calls[4]).toMatchObject({
      method: "POST",
      body: { emoji: "👍" },
    });
    expect(calls[4]?.headers["x-csrf-token"]).toBe("csrf-token-val");
    expect(calls[4]?.url).toContain(`/rooms/${ROOM_ID}/messages/11/reactions`);
    expect(calls[5]).toMatchObject({ method: "DELETE" });
    expect(calls[5]?.url).toContain(
      `/rooms/${ROOM_ID}/messages/11/reactions/${encodeURIComponent("👍")}`,
    );
    expect(calls[6]).toMatchObject({ method: "PUT", body: { last_read_seq: 11 } });
    expect(calls[6]?.url).toContain(`/rooms/${ROOM_ID}/read-receipt`);
    expect(calls[7]).toMatchObject({ method: "GET" });
    expect(calls[7]?.url).toContain(`/rooms/${ROOM_ID}/read-receipts`);
    expect(calls[8]).toMatchObject({ method: "POST", body: { is_typing: true } });
    expect(calls[8]?.url).toContain(`/rooms/${ROOM_ID}/typing`);
    expect(calls[9]?.url).toContain(
      `/tasks/${TASK_ID}/comments?limit=20&cursor=${sampleComment.id}`,
    );
    expect(calls[10]).toMatchObject({ method: "POST", body: { body: "Ship it" } });
    expect(calls[11]).toMatchObject({ method: "DELETE" });
    expect(calls[11]?.url).toContain(`/tasks/${TASK_ID}/comments/${sampleComment.id}`);
  });
});

describe("useRoomSocket ephemeral frames and sendTyping", () => {
  let host: ReturnType<typeof mountHost>;
  let sockets: FakeWebSocket[];

  function installSocketGlobal() {
    sockets = [];
    class RegisteredWebSocket extends FakeWebSocket {
      constructor(url: string) {
        super(url, sockets);
      }
    }
    vi.stubGlobal("WebSocket", RegisteredWebSocket);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
    host = mountHost();
    Object.assign(window, {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
    seedSession();
    installSocketGlobal();
  });

  afterEach(async () => {
    await act(async () => {
      host.root.unmount();
    });
    clearSession();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows a title-only moderated thread draft once", async () => {
    await act(async () => {
      host.root.render(
        createElement(PendingApprovalCard, {
          item: {
            id: "pending_thread_title",
            seq: 0,
            actor_id: "emp_1",
            actor_name: "Muse",
            body: "Ship the release",
            thread_title: "Ship the release",
            title_only: true,
            created_at: "2026-12-17T00:00:00Z",
          },
          canModerate: true,
          onDecide: async () => true,
        }),
      );
    });
    const text = host.container.text();
    expect(text).toContain("Ship the release");
    expect(text.split("Ship the release").length - 1).toBe(1);
  });

  it("parses all ephemeral frame types and ignores malformed payloads", () => {
    expect(
      parseRoomSocketFrame(
        JSON.stringify({ v: 1, type: "typing", data: { actor_id: "emp_1", is_typing: true } }),
        ROOM_ID,
      ),
    ).toEqual({
      kind: "ephemeral",
      ephemeral: {
        type: "typing",
        room_id: ROOM_ID,
        actor_id: "emp_1",
        actor_type: "human",
        is_typing: true,
      },
    });
    expect(
      parseRoomSocketFrame(
        JSON.stringify({ v: 1, type: "typing", data: { actor_id: "emp_1" } }),
        ROOM_ID,
      ),
    ).toEqual({ kind: "ignore" });
    expect(
      parseRoomSocketFrame(
        JSON.stringify({ v: 1, type: "pair.knock", room_id: "room_other", data: {} }),
        ROOM_ID,
      ),
    ).toEqual({ kind: "ignore" });
    expect(
      parseRoomSocketFrame(
        JSON.stringify({
          v: 1,
          type: "reaction.updated",
          data: { seq: 5, emoji: "🔥", actor_id: "usr_1", action: "invalid" },
        }),
        ROOM_ID,
      ),
    ).toEqual({ kind: "ignore" });
  });

  it("uses only the new room snapshot cursor, even when the previous snapshot renders during loading", async () => {
    function Harness(props: { roomId: string; enabled: boolean; lastSeq: number }) {
      useRoomSocket({ orgId: ORG_ID, ...props, onEvents: vi.fn() });
      return null;
    }
    const show = async (roomId: string, enabled: boolean, lastSeq: number) =>
      act(async () => host.root.render(createElement(Harness, { roomId, enabled, lastSeq })));
    await show(ROOM_ID, true, 100);
    sockets[0]!.dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[0]!.sent[0]!).last_seen_seq).toBe(100);
    await show("room_b", false, 100);
    await show("room_b", false, 90);
    await show("room_b", true, 7);
    sockets[1]!.dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[1]!.sent[0]!).last_seen_seq).toBe(7);
    await show("room_c", true, 5);
    sockets[2]!.dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[2]!.sent[0]!).last_seen_seq).toBe(5);
  });

  it("routes ephemeral frames without touching lastSeqRef or events, rate-limits sendTyping, and keeps revoked halt intact", async () => {
    const receivedEvents: unknown[] = [];
    const receivedEphemeral: RoomEphemeralEvent[] = [];
    const receivedHints: string[] = [];
    const syncPending = vi.fn();
    let sendTypingFn: (isTyping: boolean) => void = () => {};
    let currentStatus: RoomSocketStatus = "connecting";

    function Harness() {
      const api = useRoomSocket({
        orgId: ORG_ID,
        roomId: ROOM_ID,
        enabled: true,
        lastSeq: 0,
        onEvents: (evts) => receivedEvents.push(...evts),
        onStateChangeHint: (hint) => receivedHints.push(hint),
        onSyncPending: syncPending,
        onEphemeralEvent: (ev) => receivedEphemeral.push(ev),
      });
      sendTypingFn = api.sendTyping;
      currentStatus = api.status;
      return createElement("div", null, api.status);
    }

    await act(async () => {
      host.root.render(createElement(Harness));
      await Promise.resolve();
    });
    expect(sockets).toHaveLength(1);
    const firstSocket = sockets[0]!;

    await act(async () => {
      firstSocket.dispatchEvent(new Event("open"));
      firstSocket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ v: 1, type: "session.ready" }) }),
      );
      firstSocket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            v: 1,
            type: "room.message",
            event_id: "evt_12",
            seq: 12,
            data: { actor_type: "human", actor_id: "usr_1", body: "baseline" },
          }),
        }),
      );
    });
    expect(currentStatus).toBe("live");
    expect(receivedEvents).toHaveLength(1);

    const ephemeralFrames = [
      {
        v: 1,
        type: "typing",
        data: { room_id: ROOM_ID, actor_id: "emp_1", actor_type: "employee", is_typing: true },
      },
      {
        v: 1,
        type: "reaction.updated",
        event_id: "evt_r1",
        ts: "2026-12-17T10:00:01Z",
        data: {
          room_id: ROOM_ID,
          seq: 12,
          emoji: "🚀",
          actor_id: "usr_2",
          actor_type: "human",
          action: "add",
        },
      },
      {
        v: 1,
        type: "read_receipt.updated",
        data: { room_id: ROOM_ID, user_id: "usr_2", last_read_seq: 12 },
      },
      {
        v: 1,
        type: "task.comment.created",
        seq: 999,
        data: {
          room_id: ROOM_ID,
          task_id: TASK_ID,
          comment: {
            id: "tcmt_1",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            task_id: TASK_ID,
            actor_type: "human",
            actor_id: "usr_2",
            actor_name: "Reviewer",
            body: "Nice",
            created_at: "2026-12-17T10:00:02Z",
          },
        },
      },
      {
        v: 1,
        type: "thread.reply.created",
        data: {
          room_id: ROOM_ID,
          thread_id: "thr_1",
          parent_seq: 12,
          root_event_seq: 12,
          message: { id: "tmsg_1", body: "Reply" },
          message_count: 2,
        },
      },
      { v: 1, type: "pair.knock", data: { agent_name: "Claude" } },
      { v: 1, type: "message.pending_approval", data: { draft_id: "drf_1" } },
      {
        v: 1,
        type: "message.pending_approval.resolved",
        data: { id: "drf_1", status: "approved" },
      },
    ];

    await act(async () => {
      for (const frame of ephemeralFrames) {
        firstSocket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
      }
    });

    expect(receivedEphemeral.map((e) => e.type)).toEqual([
      "typing",
      "reaction.updated",
      "read_receipt.updated",
      "task.comment.created",
      "thread.reply.created",
      "pair.knock",
      "message.pending_approval",
      "message.pending_approval.resolved",
    ]);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedHints).toEqual([]);

    // sendTyping rate-limits `true` to >= 700ms, sends `false` immediately, and swallows errors.
    sendTypingFn(true);
    sendTypingFn(true);
    vi.advanceTimersByTime(699);
    sendTypingFn(true);
    vi.advanceTimersByTime(1);
    sendTypingFn(true);
    sendTypingFn(false);
    firstSocket.throwOnSend = true;
    expect(() => sendTypingFn(false)).not.toThrow();
    firstSocket.throwOnSend = false;

    const typingSent = firstSocket.sent
      .map((raw) => JSON.parse(raw) as { type: string; v?: number; is_typing?: boolean })
      .filter((msg) => msg.type === "typing");
    expect(typingSent).toEqual([
      { v: 1, type: "typing", is_typing: true },
      { v: 1, type: "typing", is_typing: true },
      { v: 1, type: "typing", is_typing: false },
    ]);

    // Disconnect & reconnect: last_seen_seq stays 12 (not bumped by ephemeral seq: 999).
    await act(async () => {
      firstSocket.close();
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(sockets).toHaveLength(2);
    const secondSocket = sockets[1]!;
    secondSocket.readyState = FakeWebSocket.CONNECTING;
    sendTypingFn(false);
    expect(secondSocket.sent).toHaveLength(0);

    secondSocket.readyState = FakeWebSocket.OPEN;
    await act(async () => {
      secondSocket.dispatchEvent(new Event("open"));
      secondSocket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ v: 1, type: "session.ready" }) }),
      );
    });
    const hello = JSON.parse(secondSocket.sent[0] ?? "{}") as {
      type: string;
      last_seen_seq: number;
    };
    expect(hello.type).toBe("session.hello");
    expect(hello.last_seen_seq).toBe(12);
    expect(syncPending).toHaveBeenCalledTimes(2);

    // session.revoked still halts cleanly and calls notifyUnauthorized once.
    const unauth = vi.fn();
    const unsub = onUnauthorized(unauth);
    await act(async () => {
      secondSocket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ v: 1, type: "session.revoked" }) }),
      );
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(secondSocket.closed).toBe(true);
    expect(unauth).toHaveBeenCalledTimes(1);
    expect(currentStatus).toBe("offline");
    expect(sockets).toHaveLength(2);
    unsub();
  });
});
