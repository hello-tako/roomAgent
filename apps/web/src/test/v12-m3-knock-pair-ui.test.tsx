import { act, createElement, type ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import type { RoomInviteRecord } from "../api/v11";
import { AgentManagementDrawer } from "../console/agents/AgentManagementDrawer";
import { KnockPairRadar } from "../console/agents/KnockPairRadar";
import { UniversalConnectAgentModal } from "../console/agents/UniversalConnectAgentModal";
import { loadRoomSnapshot } from "../console/room/room-api";
import { useRoomSocket } from "../console/useRoomSocket";
import { JoinPage } from "../landing/JoinPage";
import { BRAND_URLS } from "../shared/constants";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG = "org_m3_pair";
const ROOM = "room_m3_1";
const API_BASE = BRAND_URLS.API_URL.replace(/\/+$/, "");
const VALID_CODE = "KMR-ABCD-2345-EFGH-6723";
const INVITE: RoomInviteRecord = {
  invite_id: "inv_m3_1",
  code: VALID_CODE,
  expires_at: "2099-01-01T00:00:00Z",
  skill_url: `${API_BASE}/skill.md?invite=${VALID_CODE}`,
  join_url: `https://kumiro.example/join?code=${VALID_CODE}`,
  prompt_text: `Server pairing prompt for ${VALID_CODE} via /v1/pair/claim`,
};

let host: ReturnType<typeof mountHost>;
let renderSeq = 0;

const byId = (r: Host, id: string) => {
  const n = r.all().find((x) => x.attributes["data-testid"] === id);
  if (!n) throw new Error(`Missing data-testid="${id}"`);
  return n;
};
const hasId = (r: Host, id: string) => r.all().some((x) => x.attributes["data-testid"] === id);
const okJson = (v: unknown, status = 200) => Response.json(v, { status });
const makeClaim = (id: string, display_name: string, agent_kind: string) => ({
  id,
  invite_id: INVITE.invite_id,
  display_name,
  agent_kind,
  status: "pending",
});
const syncTimers = () =>
  Object.assign(window, { setTimeout, clearTimeout, setInterval, clearInterval });

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
  });
}

async function fire(target: Host, type: string, cancelable = false) {
  const ev = new Event(type, { bubbles: true, cancelable });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(3);
}

async function setVal(el: Host, val: string, kind: "input" | "change" = "input") {
  const tracked = el as Host & { _valueTracker?: { setValue: (v: string) => void } };
  const prev = el.attributes.value ?? el.value;
  el.setAttribute("value", val);
  tracked._valueTracker?.setValue(prev);
  await fire(el, kind);
}

async function render(el: ReactElement, route = "/join", lang?: "en" | "vi" | "ja") {
  renderSeq += 1;
  (window.location as unknown as { search?: string }).search = lang ? `?lang=${lang}` : "";
  await act(async () => {
    host.root.render(
      <MemoryRouter key={renderSeq} initialEntries={[route]}>
        <I18nProvider key={renderSeq}>
          <ToastProvider>{el}</ToastProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
  await flush();
}

beforeEach(() => {
  host = mountHost();
  const proto = Host.prototype as unknown as { focus?: () => void };
  if (!proto.focus) proto.focus = () => undefined;
  if (!Object.getOwnPropertyDescriptor(Host.prototype, "nodeValue")) {
    Object.defineProperty(Host.prototype, "nodeValue", {
      configurable: true,
      get(this: Host) {
        return this.textContent;
      },
      set(this: Host, val: string) {
        this.textContent = String(val);
      },
    });
  }
  syncTimers();
  Object.assign(window, {
    location: { protocol: "https:", hostname: "console.kumiro.example", assign: vi.fn() },
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  saveSession({
    orgId: ORG,
    token: ["tok", "m3", "fixture"].join("_"),
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [],
    user: {
      id: "usr_m3",
      display_name: "Owner",
      email: ["owner", "example.invalid"].join("@"),
      provider: "github",
    },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    host.root.unmount();
  });
  clearSession();
  vi.unstubAllGlobals();
});

describe("M3-E JoinPage", () => {
  it("normalizes valid ?code=, ignores injected ?code=, copies after clipboard resolve, and localizes EN/VI/JA", async () => {
    const routes = (
      <Routes>
        <Route path="/join" element={<JoinPage />} />
      </Routes>
    );
    await render(routes, `/join?code=${VALID_CODE.toLowerCase()}`);

    const input = byId(host.container, "join-code-input");
    expect(input.attributes.value).toBe(VALID_CODE);
    expect(input.attributes.class).toContain("text-[16px]");
    expect(input.attributes.class).toContain("md:text-[14px]");

    const expectedSkill = `${API_BASE}/skill.md?invite=${VALID_CODE}`;
    expect(byId(host.container, "join-skill-url").text()).toBe(expectedSkill);
    const link = byId(host.container, "join-open-skill-link");
    expect(link.attributes.href).toBe(expectedSkill);
    expect(link.attributes.target).toBe("_blank");
    expect(link.attributes.rel).toBe("noopener noreferrer");

    const prompt = byId(host.container, "join-prompt-pre").text();
    expect(prompt).toContain(VALID_CODE);
    expect(prompt).not.toMatch(/\broom_join\b/);

    let resolveClip!: () => void;
    const writeText = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveClip = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error("denied"));
    vi.stubGlobal("navigator", {
      languages: ["en-US"],
      language: "en-US",
      clipboard: { writeText },
    });

    await fire(byId(host.container, "join-copy-prompt-btn"), "click");
    expect(byId(host.container, "join-copy-prompt-btn").text()).not.toContain("Copied");
    await act(async () => resolveClip());
    await flush();
    expect(byId(host.container, "join-copy-prompt-btn").text()).toContain("Copied");
    expect(writeText).toHaveBeenCalledWith(prompt);

    await fire(byId(host.container, "join-copy-prompt-btn"), "click");
    expect(byId(host.container, "join-copy-prompt-btn").text()).not.toContain("Copied");

    await render(routes, "/join?code=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
    expect(byId(host.container, "join-code-input").value).toBe("");
    expect(hasId(host.container, "join-query-invalid")).toBe(true);
    expect(byId(host.container, "join-skill-url").text()).toBe(`${API_BASE}/skill.md`);
    expect(host.container.text()).not.toContain("<script>");

    await setVal(byId(host.container, "join-code-input"), VALID_CODE);
    expect(byId(host.container, "join-skill-url").text()).toBe(expectedSkill);
    await render(routes, `/join?code=${VALID_CODE}`, "vi");
    expect(host.container.text()).toContain("Ghép nối agent với phòng Kumiro");
    await render(routes, `/join?code=${VALID_CODE}`, "ja");
    expect(host.container.text()).toContain("エージェントを Kumiro ルームに連携");
  });
});

describe("M3-E KnockPairRadar", () => {
  it("polls, reacts to kumiro:pair-knock, approves (approve_before_post), stops polling, pings, and rejects", async () => {
    vi.useFakeTimers();
    syncTimers();
    let listCalls = 0;
    let rejectCalls = 0;
    let claims: unknown[] = [];
    const approveBodies: unknown[] = [];
    let resolveApprove!: (res: Response) => void;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/rooms/${ROOM}/pair-claims`) {
          listCalls += 1;
          return Response.json({ items: claims });
        }
        if (path.endsWith("/pair-claims/clm_1/approve") && init?.method === "POST") {
          approveBodies.push(JSON.parse(String(init.body)));
          return new Promise<Response>((res) => (resolveApprove = res));
        }
        if (path.endsWith("/pair-claims/clm_2/reject") && init?.method === "POST") {
          rejectCalls += 1;
          return Response.json({ claim_id: "clm_2", status: "rejected" });
        }
        return Response.json({});
      }),
    );

    const onApproved = vi.fn();
    const onTestPing = vi.fn();
    await render(
      <KnockPairRadar
        orgId={ORG}
        roomId={ROOM}
        invite={INVITE}
        onApproved={onApproved}
        onTestPing={onTestPing}
      />,
    );
    expect(listCalls).toBe(1);
    expect(byId(host.container, "knock-pair-radar").text()).toContain(
      "Waiting for agent to knock...",
    );

    await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
    expect(listCalls).toBe(2);

    claims = [
      {
        ...makeClaim("clm_1", "Meta Muse", "personal"),
        id: undefined,
        claim_id: "clm_1",
        client_kind: "meta_muse",
      },
    ];
    await act(async () => {
      window.dispatchEvent(new CustomEvent("kumiro:pair-knock", { detail: { roomId: "other" } }));
    });
    expect(listCalls).toBe(2);

    await act(async () => {
      window.dispatchEvent(new CustomEvent("kumiro:pair-knock", { detail: { roomId: ROOM } }));
    });
    await flush();
    expect(listCalls).toBe(3);
    expect(byId(host.container, "pair-claim-clm_1").text()).toContain("Meta Muse");

    await fire(byId(host.container, "pair-approve-moderate"), "click");
    expect(byId(host.container, "pair-approve-moderate").attributes).toHaveProperty("disabled");
    expect(approveBodies).toEqual([{ moderation_mode: "approve_before_post" }]);

    await act(async () =>
      resolveApprove(
        okJson({
          claim_id: "clm_1",
          status: "approved",
          employee_id: "emp_muse_9",
          room_id: ROOM,
          moderation_mode: "approve_before_post",
          expires_in_seconds: 300,
        }),
      ),
    );
    await flush();

    const expected = { employee_id: "emp_muse_9", display_name: "Meta Muse" };
    expect(onApproved).toHaveBeenCalledWith(expected);
    expect(byId(host.container, "knock-pair-radar").text()).toContain("Approved — ready in room");
    await fire(byId(host.container, "pair-test-ping"), "click");
    expect(onTestPing).toHaveBeenCalledWith(expected);

    const callsAfterApprove = listCalls;
    await act(async () => void (await vi.advanceTimersByTimeAsync(9000)));
    expect(listCalls).toBe(callsAfterApprove);

    claims = [makeClaim("clm_2", "Guest Bot", "custom")];
    await render(<KnockPairRadar orgId={ORG} roomId={ROOM} invite={INVITE} />);
    await fire(byId(host.container, "pair-reject"), "click");
    expect(rejectCalls).toBe(1);
    expect(byId(host.container, "knock-pair-radar").text()).toContain(
      "Request rejected — issue a new invite code to pair another agent.",
    );
  });
});

describe("M3-E Modal, Drawer, Socket & Snapshot", () => {
  it("ignores stale invite responses after reopening the same room", async () => {
    const requests: Array<(res: Response) => void> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/invites"))
        return new Promise<Response>((resolve) => requests.push(resolve));
      return okJson({ items: [] });
    });
    const show = async (open: boolean) =>
      act(async () =>
        host.root.render(
          <MemoryRouter>
            <I18nProvider>
              <ToastProvider>
                <UniversalConnectAgentModal
                  open={open}
                  orgId={ORG}
                  roomId={ROOM}
                  onClose={vi.fn()}
                />
              </ToastProvider>
            </I18nProvider>
          </MemoryRouter>,
        ),
      );
    for (let i = 0; i < 2; i++) {
      if (i) await show(false);
      await show(true);
      await fire(byId(host.container, "agent-card-muse"), "click");
      await fire(byId(host.container, "issue-invite-btn"), "click");
    }
    for (const i of [1, 0]) {
      requests[i]!(okJson({ ...INVITE, id: INVITE.invite_id, prompt_text: `prompt ${i}` }, 201));
      await flush(10);
    }
    expect(byId(host.container, "primary-payload-pre").text()).toBe("prompt 1");
  });

  it("uses createRoomInvite for Meta Muse when enabled and falls back cleanly on 404 FEATURE_DISABLED", async () => {
    const inviteBodies: unknown[] = [];
    let inviteMode: "ok" | "disabled" | "err" = "ok";
    let legacyJoinCalled = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/rooms/${ROOM}/invites` && init?.method === "POST") {
          inviteBodies.push(JSON.parse(String(init.body)));
          if (inviteMode === "ok") {
            const { invite_id: id, ...rest } = INVITE;
            return okJson({ id, ...rest }, 201);
          }
          if (inviteMode === "disabled")
            return okJson({ error: { code: "FEATURE_DISABLED", message: "Off" } }, 404);
          return okJson({ error: { code: "INTERNAL", message: "Boom" } }, 500);
        }
        if (path === `/orgs/${ORG}/rooms/${ROOM}/pair-claims`) {
          return okJson({ items: [makeClaim("clm_m", "Meta Muse", "personal")] });
        }
        if (path.endsWith("/pair-claims/clm_m/approve") && init?.method === "POST") {
          return Response.json({
            claim_id: "clm_m",
            status: "approved",
            employee_id: "emp_paired",
            room_id: ROOM,
            moderation_mode: "auto",
            expires_in_seconds: 300,
          });
        }
        if (path === `/orgs/${ORG}/employees` && init?.method === "POST")
          return Response.json({ id: "emp_leg", display_name: "Meta Muse", status: "active" });
        if (
          path.endsWith("/roles") ||
          path.endsWith("/runtime-bindings") ||
          path.endsWith("/members")
        )
          return Response.json({ ok: true });
        if (path.endsWith("/employees/emp_leg"))
          return Response.json({
            id: "emp_leg",
            display_name: "Meta Muse",
            status: "active",
            roles: [],
            permissions: [],
          });
        if (path.endsWith("/join-codes")) {
          legacyJoinCalled = true;
          return Response.json({ join_id: "j_1", code: "LEGACY-77", expires_at: "2099-01-01" });
        }
        if (path === `/orgs/${ORG}/rooms/${ROOM}`)
          return Response.json({
            room: { id: ROOM, name: "general" },
            members: [],
            task_counts: [],
            head_seq: 1,
            presence: [],
          });
        return Response.json({});
      }),
    );

    const onAgentConnected = vi.fn();
    const onProvisioned = vi.fn();
    await render(
      <UniversalConnectAgentModal
        open
        orgId={ORG}
        roomId={ROOM}
        onClose={vi.fn()}
        onAgentConnected={onAgentConnected}
        onProvisioned={onProvisioned}
      />,
    );
    await fire(byId(host.container, "agent-card-muse"), "click");
    await fire(byId(host.container, "issue-invite-btn"), "click");
    await flush(10);
    expect(inviteBodies).toEqual([{ suggested_template: "muse" }]);
    expect(byId(host.container, "primary-payload-pre").text()).toBe(INVITE.prompt_text);
    expect(hasId(host.container, "knock-pair-radar")).toBe(true);
    expect(legacyJoinCalled).toBe(false);
    await fire(byId(host.container, "pair-approve-auto"), "click");
    await flush(10);
    expect(onAgentConnected).toHaveBeenCalledWith({ id: "emp_paired", display_name: "Meta Muse" });
    await fire(byId(host.container, "connect-agent-backdrop"), "click");
    expect(onProvisioned).toHaveBeenCalledTimes(1);

    const openMuseAndIssue = async (ticks: number) => {
      await render(<UniversalConnectAgentModal open orgId={ORG} roomId={ROOM} onClose={vi.fn()} />);
      await fire(byId(host.container, "agent-card-muse"), "click");
      await fire(byId(host.container, "issue-invite-btn"), "click");
      await flush(ticks);
    };
    inviteMode = "err";
    await openMuseAndIssue(10);
    expect(legacyJoinCalled).toBe(false);
    expect(host.container.text()).toContain("Boom");
    inviteMode = "disabled";
    await openMuseAndIssue(14);
    expect(legacyJoinCalled).toBe(true);
    expect(byId(host.container, "primary-payload-pre").text()).toContain("LEGACY-77");
  });

  it("supports Drawer Test Ping and Standard Webhooks signature_format, plus snapshot pending-messages", async () => {
    const pushBodies: unknown[] = [];
    const pingCalls: Array<{ path: string; body: { body: string } }> = [];
    const emp = {
      id: "emp_1",
      display_name: "Muse",
      status: "active",
      created_at: "2026-12-17T00:00:00Z",
      roles: [],
      permissions: [],
    };
    const roomJson = {
      room: { id: ROOM, name: "general" },
      members: [{ employee_id: "emp_1", display_name: "Muse" }],
      task_counts: [],
      head_seq: 1,
      presence: [],
    };
    const pendingItem = {
      id: "pm_1",
      employee_id: "emp_1",
      employee_name: "Muse",
      body: "Draft reply",
      thread_id: null,
      status: "pending",
      created_at: "2026-12-17T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        const method = init?.method ?? "GET";
        if (path === `/orgs/${ORG}/employees/emp_1` && method === "GET") return okJson(emp);
        if (path === `/orgs/${ORG}/rooms/${ROOM}/messages` && method === "POST") {
          pingCalls.push({ path, body: JSON.parse(String(init?.body)) as { body: string } });
          return okJson({ ok: true });
        }
        if (path === `/orgs/${ORG}/agents/emp_1/push-targets` && method === "GET")
          return okJson({ targets: [] });
        if (path === `/orgs/${ORG}/agents/emp_1/push-targets` && method === "POST") {
          const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
          pushBodies.push(parsed);
          return okJson({
            id: "pt_9",
            employee_id: "emp_1",
            status: "active",
            signing_secret: ["sec", "fixture", "99"].join("_"),
            ...parsed,
          });
        }
        if (path === `/orgs/${ORG}/rooms/${ROOM}`) return okJson(roomJson);
        if (path === `/orgs/${ORG}/rooms/${ROOM}/pending-messages`)
          return okJson({ items: [pendingItem] });
        if (path.endsWith("/messages")) return okJson({ events: [], head_seq: 1, has_more: false });
        if (path.endsWith("/events")) return okJson({ events: [], has_more: false });
        return okJson({ items: [] });
      }),
    );

    await render(
      <AgentManagementDrawer open orgId={ORG} employeeId="emp_1" rooms={[]} onClose={vi.fn()} />,
    );
    expect(byId(host.container, "drawer-test-ping-btn").attributes).toHaveProperty("disabled");

    await render(
      <AgentManagementDrawer
        open
        orgId={ORG}
        employeeId="emp_1"
        currentRoomId={ROOM}
        rooms={[{ id: ROOM, name: "general" }]}
        onClose={vi.fn()}
      />,
    );
    await fire(byId(host.container, "drawer-test-ping-btn"), "click");
    expect(pingCalls).toHaveLength(1);
    expect(pingCalls[0]!.body.body).toContain("@Muse");

    await fire(byId(host.container, "drawer-tab-push"), "click");
    const kindSel = host.container
      .all()
      .find((n) => n.tagName === "select" && n.attributes["aria-label"] === "Target kind")!;
    await setVal(kindSel, "standard_webhooks", "change");
    expect(
      host.container
        .all()
        .find((n) => n.attributes.id === "dr-push-sig-format")
        ?.children.find((o) => o.attributes.value === "standard_webhooks")?.selected,
    ).toBe(true);
    const urlInput = host.container.all().find((n) => n.tagName === "input")!;
    await setVal(urlInput, "https://agent.example/hook", "input");
    await fire(
      host.container.all().find((n) => n.tagName === "form")!,
      "submit",
      true,
    );
    expect(pushBodies).toEqual([
      {
        kind: "standard_webhooks",
        url: "https://agent.example/hook",
        signature_format: "standard_webhooks",
      },
    ]);

    const snap = await loadRoomSnapshot(ORG, ROOM);
    expect(snap.pendingMessages).toEqual([
      {
        id: "pm_1",
        seq: 0,
        actor_id: "emp_1",
        actor_name: "Muse",
        body: "Draft reply",
        created_at: "2026-12-17T00:00:00Z",
      },
    ]);
  });

  it("useRoomSocket dispatches kumiro:pair-knock without advancing lastSeqRef", async () => {
    vi.useFakeTimers();
    syncTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      readyState = 1;
      sent: string[] = [];
      constructor(public url: string) {
        super();
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );

    const knocks: unknown[] = [];
    window.addEventListener("kumiro:pair-knock", (ev) => knocks.push((ev as CustomEvent).detail));
    const Harness = () => {
      useRoomSocket({ orgId: ORG, roomId: ROOM, enabled: true, lastSeq: 7, onEvents: vi.fn() });
      return null;
    };
    await act(async () => host.root.render(createElement(Harness)));
    const ws1 = sockets[0]!;
    await act(async () => {
      ws1.dispatchEvent(new Event("open"));
      ws1.dispatchEvent(new MessageEvent("message", { data: '{"type":"session.ready"}' }));
      ws1.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            v: 1,
            type: "pair.knock",
            seq: 999,
            data: { claim_id: "clm_k", display_name: "Muse" },
          }),
        }),
      );
    });
    expect(JSON.parse(ws1.sent[0]!).last_seen_seq).toBe(7);
    expect(knocks).toEqual([{ roomId: ROOM, data: { claim_id: "clm_k", display_name: "Muse" } }]);

    await act(async () => {
      ws1.close();
      await vi.advanceTimersByTimeAsync(1000);
    });
    const ws2 = sockets[1]!;
    await act(async () => ws2.dispatchEvent(new Event("open")));
    expect((JSON.parse(ws2.sent[0]!) as { last_seen_seq: number }).last_seen_seq).toBe(7);
  });
});
