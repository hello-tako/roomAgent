import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/kumiro";
import { clearSession, saveSession } from "../api/session";
import {
  computeMinimalTextDelta,
  downloadArtifactExport,
  downloadArtifactMedia,
  isFeatureDisabledError,
  uploadArtifactMedia,
} from "../api/w3";
import { W3CollabPage, evaluateSheetCell } from "../console/W3CollabPage";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ORG_ID = "org_placeholder_w3_01";
const ROOM_ID = "room_placeholder_w3_01";
const ROOM_B_ID = "room_placeholder_w3_02";

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    user: {
      id: "usr_placeholder_w3_01",
      display_name: "Placeholder Lead",
      email: "placeholder-lead@kumiro.example",
      provider: "github",
    },
    rooms: [
      {
        id: ROOM_ID,
        name: "collab-studio",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T00:00:00.000Z",
      },
      {
        id: ROOM_B_ID,
        name: "release-ops",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T00:01:00.000Z",
      },
    ],
    activeWorkspace: {
      id: ORG_ID,
      name: "Placeholder W3 Workspace",
      slug: "placeholder-w3-workspace",
      status: "active",
      role: "owner",
    },
  }),
}));

let host: ReturnType<typeof mountHost>;

function setField(container: Host, id: string, value: string) {
  const field = container
    .all()
    .find(
      (node) =>
        (node.tagName === "input" || node.tagName === "textarea") && node.attributes.id === id,
    );
  if (!field) throw new Error(`Missing field#${id}`);
  field.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: field });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function changeSelectById(container: Host, id: string, value: string) {
  const select = container
    .all()
    .find((node) => node.tagName === "select" && node.attributes.id === id);
  if (!select) throw new Error(`Missing select#${id}`);
  select.value = value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function submitFormContaining(container: Host, buttonText: string) {
  const button = container.button(buttonText);
  const form = container
    .all()
    .find((node) => node.tagName === "form" && node.all().includes(button));
  if (!form) throw new Error(`Missing form for ${buttonText}`);
  const event = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: form });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

async function flushUi() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function renderW3Page(initialTab?: "doc" | "artifacts" | "threads" | "share") {
  return act(async () => {
    host.root.render(
      <MemoryRouter>
        <I18nProvider>
          <ToastProvider>
            <W3CollabPage initialTab={initialTab} />
          </ToastProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
}

const SAMPLE_DOC = {
  id: "doc_placeholder_01",
  org_id: ORG_ID,
  room_id: ROOM_ID,
  title: "W3 Architecture Spec",
  yjs_state_b64: "AQID",
  yjs_sv_b64: "AA==",
  plain_text: "Initial CRDT draft merged from human + agent.",
  version: 2,
  updated_by_type: "employee",
  updated_by_id: "emp_placeholder_claude",
  created_at: "2026-12-16T00:00:00.000Z",
  updated_at: "2026-12-16T00:05:00.000Z",
  cursors: [
    {
      doc_id: "doc_placeholder_01",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      actor_type: "human",
      actor_id: "usr_placeholder_w3_01",
      display_name: "Placeholder Lead",
      color: "#2de2c4",
      anchor: 12,
      head: 12,
      status: "editing",
      updated_at: "2026-12-16T00:05:00.000Z",
    },
    {
      doc_id: "doc_placeholder_01",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      actor_type: "employee",
      actor_id: "emp_placeholder_claude",
      display_name: "Claude Architect",
      color: "#8b7bff",
      anchor: 42,
      head: 42,
      status: "viewing",
      updated_at: "2026-12-16T00:05:00.000Z",
    },
  ],
};

const SAMPLE_ARTIFACTS = [
  {
    id: "art_doc_01",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "doc",
    title: "Release Runbook",
    doc_id: "doc_placeholder_01",
    content: { markdown: "# Release Runbook\n\nCheck migrations 0070-0079." },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: null,
    review_status: "in_review",
    current_version: 1,
    created_by_type: "human",
    created_by_id: "usr_placeholder_w3_01",
    created_at: "2026-12-16T00:00:00.000Z",
    updated_at: "2026-12-16T00:00:00.000Z",
  },
  {
    id: "art_board_02",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "board",
    title: "W3 Launch Board",
    doc_id: null,
    content: {
      columns: [
        { id: "todo", title: "To Do", cards: [{ id: "c1", title: "Verify CRDT merge" }] },
        { id: "done", title: "Done", cards: [{ id: "c2", title: "Run migrations" }] },
      ],
    },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: null,
    review_status: "draft",
    current_version: 1,
    created_by_type: "employee",
    created_by_id: "emp_placeholder_codex",
    created_at: "2026-12-16T00:01:00.000Z",
    updated_at: "2026-12-16T00:01:00.000Z",
  },
  {
    id: "art_code_03",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "code",
    title: "CRDT Sync Handler Diff",
    doc_id: null,
    content: {
      file_path: "apps/api/src/w3-crdt-collab.ts",
      diff: "@@ -10,2 +10,3 @@\n+export function applyCrDtSync() {}",
    },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: "https://github.com/kumiro-example/room-agent/pull/88",
    review_status: "in_review",
    current_version: 2,
    created_by_type: "employee",
    created_by_id: "emp_placeholder_codex",
    created_at: "2026-12-16T00:02:00.000Z",
    updated_at: "2026-12-16T00:02:00.000Z",
  },
  {
    id: "art_canvas_04",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "canvas",
    title: "System Topology Canvas",
    doc_id: null,
    content: {
      nodes: [
        { id: "n1", type: "rect", label: "RoomDO SQLite" },
        { id: "n2", type: "diagram", label: "R2 Exports" },
      ],
      edges: [{ from: "n1", to: "n2", label: "snapshots" }],
    },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: null,
    review_status: "approved",
    current_version: 1,
    created_by_type: "human",
    created_by_id: "usr_placeholder_w3_01",
    created_at: "2026-12-16T00:03:00.000Z",
    updated_at: "2026-12-16T00:03:00.000Z",
  },
  {
    id: "art_media_05",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "media",
    title: "Architecture Preview PNG",
    doc_id: null,
    content: {
      filename: "architecture-preview.png",
      caption: "W3 console viewport capture",
      mime_type: "image/png",
    },
    r2_key: "w3/org/room/art_media_05/architecture-preview.png",
    mime_type: "image/png",
    byte_size: 4096,
    sha256: "abcdef1234567890",
    linked_pr_url: null,
    review_status: "published",
    current_version: 1,
    created_by_type: "human",
    created_by_id: "usr_placeholder_w3_01",
    created_at: "2026-12-16T00:04:00.000Z",
    updated_at: "2026-12-16T00:04:00.000Z",
  },
  {
    id: "art_sheet_06",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "sheet",
    title: "Token Budget Sheet",
    doc_id: null,
    content: {
      cells: {
        A1: "Module",
        B1: "Credits",
        A2: "CRDT",
        B2: 120,
        A3: "Share",
        B3: 80,
        A4: "Total",
        B4: "=SUM(B2:B3)",
      },
    },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: null,
    review_status: "draft",
    current_version: 1,
    created_by_type: "human",
    created_by_id: "usr_placeholder_w3_01",
    created_at: "2026-12-16T00:05:00.000Z",
    updated_at: "2026-12-16T00:05:00.000Z",
  },
];

beforeEach(() => {
  host = mountHost();
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-w3-session",
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder W3 Workspace",
        slug: "placeholder-w3-workspace",
        status: "active",
        role: "owner",
      },
    ],
    user: {
      id: "usr_placeholder_w3_01",
      display_name: "Placeholder Lead",
      email: "placeholder-lead@kumiro.example",
      provider: "github",
    },
  });
});

afterEach(async () => {
  await act(async () => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("W3CollabPage", () => {
  it("evaluates deterministic spreadsheet formulas safely without eval", () => {
    const cells = {
      A1: 10,
      A2: 20,
      A3: 30,
      A4: "Header",
      A5: "",
      B1: "=SUM(A1:A3)",
      B2: "=AVG(A1:A3)",
      B3: "=A1+A2",
      B4: "=AVERAGE(A1:A3, 60)",
      B5: "=COUNT(A1:A5, 99)",
      B6: "=(A1 + A2) * 2 - -5",
      B7: "=-A1 + (A3 / (2 + 3))",
      C1: "=C2",
      C2: "=C1",
      C3: "=A1 / 0",
      C4: "=A4 * 2",
      C5: "=UNKNOWN_FN(A1)",
    };
    expect(evaluateSheetCell("B1", cells)).toBe("60");
    expect(evaluateSheetCell("B2", cells)).toBe("20");
    expect(evaluateSheetCell("B3", cells)).toBe("30");
    expect(evaluateSheetCell("B4", cells)).toBe("30");
    expect(evaluateSheetCell("B5", cells)).toBe("4");
    expect(evaluateSheetCell("B6", cells)).toBe("65");
    expect(evaluateSheetCell("B7", cells)).toBe("-4");
    expect(evaluateSheetCell("C1", cells)).toBe("#CYCLE!");
    expect(evaluateSheetCell("C3", cells)).toBe("#DIV/0!");
    expect(evaluateSheetCell("C4", cells)).toBe("#VALUE!");
    expect(evaluateSheetCell("C5", cells)).toBe("#ERROR!");
  });

  it("checks FEATURE_DISABLED error code specifically on 404 and orders ApiError arguments in downloadArtifactExport", async () => {
    expect(isFeatureDisabledError(new ApiError(404, "FEATURE_DISABLED", "Disabled"))).toBe(true);
    expect(isFeatureDisabledError(new ApiError(404, "NOT_FOUND", "Artifact not found"))).toBe(
      false,
    );
    expect(isFeatureDisabledError(new ApiError(403, "FEATURE_DISABLED", "Forbidden"))).toBe(false);
    expect(isFeatureDisabledError(new Error("404"))).toBe(false);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "NOT_FOUND", message: "Artifact missing from room." } },
          { status: 404 },
        ),
      )
      .mockResolvedValueOnce(new Response("Upstream renderer unavailable", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);

    let err1: unknown;
    try {
      await downloadArtifactExport(ORG_ID, ROOM_ID, "art_missing", "pdf");
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(ApiError);
    expect((err1 as ApiError).status).toBe(404);
    expect((err1 as ApiError).code).toBe("NOT_FOUND");
    expect((err1 as ApiError).message).toContain("Artifact missing from room.");
    expect(isFeatureDisabledError(err1)).toBe(false);

    let err2: unknown;
    try {
      await downloadArtifactExport(ORG_ID, ROOM_ID, "art_missing", "md");
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(ApiError);
    expect((err2 as ApiError).status).toBe(502);
    expect((err2 as ApiError).code).toBe("EXPORT_FAILED");
    expect((err2 as ApiError).message).toContain("Upstream renderer unavailable");
  });

  it("computes minimal UTF-16 text deltas without splitting surrogate pairs and uploads/downloads media", async () => {
    const applyDelta = (
      base: string,
      delta: { index: number; delete_count: number; insert: string },
    ) => base.slice(0, delta.index) + delta.insert + base.slice(delta.index + delta.delete_count);

    const prev = "Header line\nDraft body section\nFooter line";
    const next = "Header line\nApproved body section\nFooter line";
    const delta = computeMinimalTextDelta(prev, next);
    expect(delta).toEqual({
      index: "Header line\n".length,
      delete_count: "Draft".length,
      insert: "Approved",
    });
    expect(applyDelta(prev, delta)).toBe(next);

    // Emoji pair sharing identical 0xD83D high surrogate: 😀 (\uD83D\uDE00) -> 😎 (\uD83D\uDE0E)
    const emojiPrev = "Status 😀 Ready";
    const emojiNext = "Status 😎 Ready";
    const emojiDelta = computeMinimalTextDelta(emojiPrev, emojiNext);
    expect(emojiDelta).toEqual({
      index: "Status ".length,
      delete_count: 2,
      insert: "😎",
    });
    expect(applyDelta(emojiPrev, emojiDelta)).toBe(emojiNext);

    const prependEmoji = computeMinimalTextDelta("😀", "😎😀");
    expect(prependEmoji).toEqual({ index: 0, delete_count: 0, insert: "😎" });
    expect(applyDelta("😀", prependEmoji)).toBe("😎😀");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        expect(new Headers(init.headers).get("authorization")).toBe(
          "Bearer placeholder-w3-session",
        );
        if (u.pathname.endsWith("/collab/artifacts/art_media_05/media") && method === "POST") {
          return Response.json({
            artifact: {
              ...SAMPLE_ARTIFACTS[4],
              byte_size: 4,
              mime_type: "image/png",
            },
          });
        }
        if (u.pathname.endsWith("/collab/artifacts/art_media_05/media") && method === "GET") {
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        throw new Error(`Unexpected media request: ${method} ${u.pathname}`);
      }),
    );

    const uploaded = await uploadArtifactMedia(
      ORG_ID,
      ROOM_ID,
      "art_media_05",
      new Uint8Array([137, 80, 78, 71]),
      "image/png",
    );
    expect(uploaded.byte_size).toBe(4);

    const downloaded = await downloadArtifactMedia(ORG_ID, ROOM_ID, "art_media_05");
    expect(downloaded.contentType).toBe("image/png");
    expect(downloaded.sizeBytes).toBe(4);
  });

  it("renders a graceful feature-disabled banner on 404 FEATURE_DISABLED across all modules", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "FEATURE_DISABLED", message: "Feature is disabled." } },
          { status: 404 },
        ),
      ),
    );

    await renderW3Page("doc");
    await flushUi();
    expect(host.container.text()).toContain(
      "This W3 collaboration module is disabled by workspace feature flags.",
    );

    await act(async () => {
      await host.container.click("Rich Artifacts");
    });
    expect(host.container.text()).toContain(
      "This W3 collaboration module is disabled by workspace feature flags.",
    );

    await act(async () => {
      await host.container.click("Threads");
    });
    expect(host.container.text()).toContain(
      "This W3 collaboration module is disabled by workspace feature flags.",
    );
  });

  it("supports Live Doc CRDT cursors, sync & restore, 6 Rich Artifact types, review & comments, Threads summary, and Share & Export", async () => {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: u.pathname, method, body });

        if (u.pathname.endsWith("/collab/docs") && method === "GET") {
          return Response.json({ docs: [SAMPLE_DOC] });
        }
        if (u.pathname.endsWith("/collab/docs/doc_placeholder_01") && method === "GET") {
          return Response.json({ doc: SAMPLE_DOC, cursors: SAMPLE_DOC.cursors });
        }
        if (u.pathname.endsWith("/collab/docs/doc_placeholder_01/versions") && method === "GET") {
          return Response.json({
            versions: [
              {
                id: "snap_01",
                doc_id: "doc_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                version: 1,
                yjs_state_b64: "AQ==",
                plain_text: "Baseline v1 text",
                actor_type: "human",
                actor_id: "usr_placeholder_w3_01",
                restored_from_version: null,
                created_at: "2026-12-16T00:00:00.000Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/collab/docs/doc_placeholder_01/awareness") && method === "POST") {
          return Response.json({ cursors: SAMPLE_DOC.cursors });
        }
        if (u.pathname.endsWith("/collab/docs/doc_placeholder_01/sync") && method === "POST") {
          const td = (
            body as { text_delta?: { index?: number; delete_count?: number; insert?: string } }
          ).text_delta;
          const idx = td?.index ?? 0;
          const del = td?.delete_count ?? 0;
          const ins = td?.insert ?? "";
          const nextPlain =
            SAMPLE_DOC.plain_text.slice(0, idx) + ins + SAMPLE_DOC.plain_text.slice(idx + del);
          const docWithoutCursors: Partial<typeof SAMPLE_DOC> = { ...SAMPLE_DOC };
          delete docWithoutCursors.cursors;
          return Response.json({
            doc: {
              ...docWithoutCursors,
              version: 3,
              plain_text: nextPlain,
            },
          });
        }
        if (u.pathname.endsWith("/collab/docs/doc_placeholder_01/restore") && method === "POST") {
          const docWithoutCursors: Partial<typeof SAMPLE_DOC> = { ...SAMPLE_DOC };
          delete docWithoutCursors.cursors;
          return Response.json({
            doc: {
              ...docWithoutCursors,
              version: 4,
              plain_text: "Baseline v1 text",
            },
          });
        }

        if (u.pathname.endsWith("/collab/artifacts") && method === "GET") {
          return Response.json({ artifacts: SAMPLE_ARTIFACTS });
        }
        if (u.pathname.match(/\/collab\/artifacts\/art_[^/]+$/) && method === "GET") {
          const id = u.pathname.split("/").at(-1);
          const found = SAMPLE_ARTIFACTS.find((a) => a.id === id) ?? SAMPLE_ARTIFACTS[0]!;
          return Response.json({
            artifact: found,
            reviews:
              found.id === "art_doc_01"
                ? [
                    {
                      id: "rev_00",
                      artifact_id: "art_doc_01",
                      org_id: ORG_ID,
                      room_id: ROOM_ID,
                      version: 1,
                      action: "submit_review",
                      from_status: "draft",
                      to_status: "in_review",
                      reviewer_type: "employee",
                      reviewer_id: "emp_placeholder_codex",
                      note: "Initial submission.",
                      created_at: "2026-12-16T00:01:00.000Z",
                    },
                  ]
                : [],
            comments: [
              {
                id: "cmt_01",
                artifact_id: found.id,
                org_id: ORG_ID,
                room_id: ROOM_ID,
                anchor_kind: "line",
                anchor_ref: "L14",
                body: "Verify deterministic output.",
                resolved: false,
                resolved_by: null,
                resolved_at: null,
                author_type: "employee",
                author_id: "emp_placeholder_claude",
                created_at: "2026-12-16T00:02:00.000Z",
                updated_at: "2026-12-16T00:02:00.000Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/collab/artifacts/art_doc_01/review") && method === "POST") {
          return Response.json({
            artifact: { ...SAMPLE_ARTIFACTS[0], review_status: "approved" },
            review: {
              id: "rev_01",
              artifact_id: "art_doc_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              version: 1,
              action: "approve",
              from_status: "in_review",
              to_status: "approved",
              reviewer_type: "human",
              reviewer_id: "usr_placeholder_w3_01",
              note: (body as { note?: string }).note ?? null,
              created_at: "2026-12-16T00:10:00.000Z",
            },
          });
        }
        if (u.pathname.endsWith("/collab/artifacts/art_doc_01/comments") && method === "POST") {
          return Response.json(
            {
              comment: {
                id: "cmt_02",
                artifact_id: "art_doc_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                anchor_kind: (body as { anchor_kind: string }).anchor_kind,
                anchor_ref: (body as { anchor_ref: string }).anchor_ref,
                body: (body as { body: string }).body,
                resolved: false,
                resolved_by: null,
                resolved_at: null,
                author_type: "human",
                author_id: "usr_placeholder_w3_01",
                created_at: "2026-12-16T00:11:00.000Z",
                updated_at: "2026-12-16T00:11:00.000Z",
              },
            },
            { status: 201 },
          );
        }
        if (
          u.pathname.endsWith("/collab/artifacts/art_doc_01/comments/cmt_01/resolve") &&
          method === "POST"
        ) {
          return Response.json({
            comment: {
              id: "cmt_01",
              artifact_id: "art_doc_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              anchor_kind: "line",
              anchor_ref: "L14",
              body: "Verify deterministic output.",
              resolved: true,
              resolved_by: "usr_placeholder_w3_01",
              resolved_at: "2026-12-16T00:12:00.000Z",
              author_type: "employee",
              author_id: "emp_placeholder_claude",
              created_at: "2026-12-16T00:02:00.000Z",
              updated_at: "2026-12-16T00:12:00.000Z",
            },
          });
        }

        if (u.pathname.endsWith("/threads") && method === "GET") {
          return Response.json({
            threads: [
              {
                id: "thr_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                root_event_seq: 12,
                title: "CRDT Convergence Review",
                linked_task_id: "task_00000000000000000000000000000001",
                summary_text: null,
                summarized_at: null,
                message_count: 1,
                created_by_type: "human",
                created_by_id: "usr_placeholder_w3_01",
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:00:00.000Z",
                messages: [],
              },
            ],
          });
        }
        if (u.pathname.endsWith("/threads/thr_01") && method === "GET") {
          return Response.json({
            thread: {
              id: "thr_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              root_event_seq: 12,
              title: "CRDT Convergence Review",
              linked_task_id: "task_00000000000000000000000000000001",
              summary_text: null,
              summarized_at: null,
              message_count: 1,
              created_by_type: "human",
              created_by_id: "usr_placeholder_w3_01",
              created_at: "2026-12-16T00:00:00.000Z",
              updated_at: "2026-12-16T00:00:00.000Z",
            },
            messages: [
              {
                id: "msg_01",
                thread_id: "thr_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                author_type: "employee",
                author_id: "emp_placeholder_claude",
                body: "Two concurrent updates converged cleanly.",
                linked_task_id: "task_00000000000000000000000000000001",
                created_at: "2026-12-16T00:01:00.000Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/threads/thr_01/replies") && method === "POST") {
          return Response.json(
            {
              message: {
                id: "msg_02",
                thread_id: "thr_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                author_type: "human",
                author_id: "usr_placeholder_w3_01",
                body: (body as { body: string }).body,
                linked_task_id: (body as { linked_task_id?: string }).linked_task_id ?? null,
                created_at: "2026-12-16T00:05:00.000Z",
              },
            },
            { status: 201 },
          );
        }
        if (u.pathname.endsWith("/threads/thr_01/summarize") && method === "POST") {
          return Response.json({
            thread: {
              id: "thr_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              root_event_seq: 12,
              title: "CRDT Convergence Review",
              linked_task_id: "task_00000000000000000000000000000001",
              summary_text:
                "Participants: Placeholder Lead, Claude Architect. Linked tasks: task_00000000000000000000000000000001, task_00000000000000000000000000000002. Action items: Ship W3.",
              summarized_at: "2026-12-16T00:06:00.000Z",
              message_count: 2,
              created_by_type: "human",
              created_by_id: "usr_placeholder_w3_01",
              created_at: "2026-12-16T00:00:00.000Z",
              updated_at: "2026-12-16T00:06:00.000Z",
            },
          });
        }

        if (u.pathname.endsWith("/collab/artifacts/art_doc_01/export") && method === "GET") {
          const authHeader = new Headers(init?.headers).get("authorization");
          expect(authHeader).toBe("Bearer placeholder-w3-session");
          const fmt = u.searchParams.get("format") ?? "md";
          return new Response(`mock-${fmt}-export`, {
            status: 200,
            headers: { "content-type": fmt === "pdf" ? "application/pdf" : "text/markdown" },
          });
        }
        if (u.pathname.endsWith("/shares") && method === "GET") {
          return Response.json({ shares: [] });
        }
        if (u.pathname.endsWith("/shares") && method === "POST") {
          return Response.json(
            {
              share_token: "placeholder-shr-token-01",
              share_path: "/v1/shares/placeholder-shr-token-01",
              share: {
                id: "shr_id_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                artifact_id: "art_doc_01",
                allow_export: true,
                has_password: true,
                expires_at: "2099-12-31T00:00:00.000Z",
                revoked_at: null,
                view_count: 0,
                last_viewed_at: null,
                created_by_type: "human",
                created_by_id: "usr_placeholder_w3_01",
                created_at: "2026-12-16T00:10:00.000Z",
              },
            },
            { status: 201 },
          );
        }
        if (u.pathname.endsWith("/collab/shares/shr_id_01/revoke") && method === "POST") {
          return Response.json({
            share: {
              id: "shr_id_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              artifact_id: "art_doc_01",
              allow_export: true,
              has_password: true,
              expires_at: "2099-12-31T00:00:00.000Z",
              revoked_at: "2026-12-16T00:15:00.000Z",
              view_count: 0,
              last_viewed_at: null,
              created_by_type: "human",
              created_by_id: "usr_placeholder_w3_01",
              created_at: "2026-12-16T00:10:00.000Z",
            },
          });
        }

        throw new Error(`Unexpected request: ${method} ${u.pathname}`);
      }),
    );

    // 1. Live Doc (CRDT): cursors, sync, and version restore
    await renderW3Page("doc");
    await flushUi();

    expect(host.container.text()).toContain("W3 Architecture Spec");
    expect(host.container.text()).toContain("v2");
    expect(host.container.text()).toContain("Placeholder Lead");
    expect(host.container.text()).toContain("Claude Architect");

    await host.container.click("Broadcast Cursor");
    await flushUi();
    expect(calls).toContainEqual(
      expect.objectContaining({
        path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/docs/doc_placeholder_01/awareness`,
        method: "POST",
      }),
    );

    await setField(host.container, "w3-doc-editor", "Updated CRDT text from test");
    await host.container.click("Save / Sync Update");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/docs/doc_placeholder_01/sync`,
      method: "POST",
      body: {
        text_delta: {
          index: 0,
          delete_count: SAMPLE_DOC.plain_text.length,
          insert: "Updated CRDT text from test",
        },
      },
    });
    expect(host.container.text()).toContain("v3");
    // Collaborator cursors remain preserved when /sync omits res.cursors
    expect(host.container.text()).toContain("Claude Architect");

    await host.container.click("Restore");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/docs/doc_placeholder_01/restore`,
      method: "POST",
      body: { version: 1 },
    });
    expect(host.container.text()).toContain("v4");
    expect(host.container.text()).toContain("Claude Architect");

    // 2. Rich Artifacts: 6 types, approve review, add & resolve comment
    await host.container.click("Rich Artifacts");
    await flushUi();

    expect(host.container.text()).toContain("Release Runbook");
    expect(host.container.text()).toContain("W3 Launch Board");
    expect(host.container.text()).toContain("CRDT Sync Handler Diff");
    expect(host.container.text()).toContain("System Topology Canvas");
    expect(host.container.text()).toContain("Architecture Preview PNG");
    expect(host.container.text()).toContain("Token Budget Sheet");

    await setField(host.container, "w3-review-note", "Ready for release.");
    await host.container.click("Approve");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01/review`,
      method: "POST",
      body: { action: "approve", note: "Ready for release." },
    });
    // Chronological ascending review log: initial submit_review appears before new approve entry
    const pageTextAfterApprove = host.container.text();
    expect(pageTextAfterApprove.indexOf("Initial submission.")).toBeLessThan(
      pageTextAfterApprove.indexOf("Ready for release."),
    );

    await setField(host.container, "w3-comment-ref", "L22");
    await setField(host.container, "w3-comment-body", "Confirm rollback SQL.");
    await submitFormContaining(host.container, "Add Comment");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01/comments`,
      method: "POST",
      body: { anchor_kind: "line", anchor_ref: "L22", body: "Confirm rollback SQL." },
    });

    await host.container.click("Resolve");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01/comments/cmt_01/resolve`,
      method: "POST",
      body: {},
    });

    // Select Sheet artifact and verify computed SUM & Formula View toggle
    const sheetBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Token Budget Sheet"));
    if (!sheetBtn) throw new Error("Missing Token Budget Sheet button");
    const sheetClick = new Event("click", { bubbles: true });
    Object.defineProperty(sheetClick, "target", { value: sheetBtn });
    await act(async () => {
      host.container.dispatchEvent(sheetClick);
    });
    await flushUi();
    expect(host.container.text()).toContain("200");
    await host.container.click("Show Formulas");
    expect(host.container.text()).toContain("=SUM(B2:B3)");

    // Select Code artifact and verify GitHub PR link
    const codeBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("CRDT Sync Handler Diff"));
    if (!codeBtn) throw new Error("Missing CRDT Sync Handler Diff button");
    const codeClick = new Event("click", { bubbles: true });
    Object.defineProperty(codeClick, "target", { value: codeBtn });
    await act(async () => {
      host.container.dispatchEvent(codeClick);
    });
    await flushUi();
    expect(host.container.text()).toContain("View Pull Request");

    // 3. Threads: reply with linked task ID & summarize thread
    await host.container.click("Threads");
    await flushUi();
    expect(host.container.text()).toContain("CRDT Convergence Review");
    expect(host.container.text()).toContain("Two concurrent updates converged cleanly.");

    await setField(host.container, "w3-reply-body", "Follow-up task linked.");
    await setField(host.container, "w3-reply-task-id", "task_00000000000000000000000000000002");
    await submitFormContaining(host.container, "Send Reply");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/threads/thr_01/replies`,
      method: "POST",
      body: {
        body: "Follow-up task linked.",
        linked_task_id: "task_00000000000000000000000000000002",
      },
    });

    await host.container.click("Summarize Thread");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/threads/thr_01/summarize`,
      method: "POST",
      body: {},
    });
    expect(host.container.text()).toContain("Thread Summary");

    // 4. Share & Export: verify authenticated export download, create share, revoke share
    await host.container.click("Share & Export");
    await flushUi();
    await changeSelectById(host.container, "w3-share-artifact-select", "art_doc_01");
    await flushUi();

    await host.container.click("Export PDF");
    await flushUi();
    await host.container.click("Export Markdown");
    await flushUi();
    await host.container.click("Export ZIP");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01/export`,
      method: "GET",
      body: null,
    });

    await setField(host.container, "w3-share-password", "placeholder-pass-123");
    await submitFormContaining(host.container, "Create Share Link");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01/shares`,
      method: "POST",
      body: {
        ttl_hours: 24,
        password: "placeholder-pass-123",
        allow_export: true,
      },
    });
    expect(host.container.text()).toContain("/v1/shares/placeholder-shr-token-01");

    await host.container.click("Revoke");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/shares/shr_id_01/revoke`,
      method: "POST",
      body: {},
    });
    expect(host.container.text()).toContain("Revoked");
  });

  it("resets shareArtifactId on room switch without querying Room A artifact against Room B and renders Expired shares", async () => {
    const requestedPaths: string[] = [];
    const roomBArtifact = {
      id: "art_room_b_01",
      org_id: ORG_ID,
      room_id: ROOM_B_ID,
      kind: "doc",
      title: "Room B Incident Postmortem",
      doc_id: "doc_room_b_01",
      content: {},
      collab_plain_text: "Live CRDT postmortem text from Room B",
      r2_key: null,
      mime_type: null,
      byte_size: null,
      sha256: null,
      linked_pr_url: null,
      review_status: "approved",
      current_version: 1,
      created_by_type: "human",
      created_by_id: "usr_placeholder_w3_01",
      created_at: "2026-12-16T00:00:00.000Z",
      updated_at: "2026-12-16T00:00:00.000Z",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        requestedPaths.push(`${method} ${u.pathname}`);

        // Room A endpoints
        if (u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/docs` && method === "GET") {
          return Response.json({ docs: [] });
        }
        if (
          u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts` &&
          method === "GET"
        ) {
          return Response.json({ artifacts: [SAMPLE_ARTIFACTS[0]] });
        }
        if (
          u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01` &&
          method === "GET"
        ) {
          return Response.json({ artifact: SAMPLE_ARTIFACTS[0], reviews: [], comments: [] });
        }
        if (
          u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/collab/artifacts/art_doc_01/shares` &&
          method === "GET"
        ) {
          return Response.json({ shares: [] });
        }
        if (u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/threads` && method === "GET") {
          return Response.json({ threads: [] });
        }

        // Room B endpoints — querying art_doc_01 here would be a 404 NOT_FOUND cross-room leak
        if (
          u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_B_ID}/collab/artifacts/art_doc_01/shares`
        ) {
          return Response.json(
            { error: { code: "NOT_FOUND", message: "Artifact belongs to another room." } },
            { status: 404 },
          );
        }
        if (u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_B_ID}/collab/docs` && method === "GET") {
          return Response.json({ docs: [] });
        }
        if (
          u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_B_ID}/collab/artifacts` &&
          method === "GET"
        ) {
          return Response.json({ artifacts: [roomBArtifact] });
        }
        if (
          u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_B_ID}/collab/artifacts/art_room_b_01` &&
          method === "GET"
        ) {
          return Response.json({ artifact: roomBArtifact, reviews: [], comments: [] });
        }
        if (
          u.pathname ===
            `/orgs/${ORG_ID}/rooms/${ROOM_B_ID}/collab/artifacts/art_room_b_01/shares` &&
          method === "GET"
        ) {
          return Response.json({
            shares: [
              {
                id: "shr_expired_01",
                org_id: ORG_ID,
                room_id: ROOM_B_ID,
                artifact_id: "art_room_b_01",
                share_path: "/v1/shares/expired-token-01",
                allow_export: false,
                has_password: false,
                expires_at: "2020-01-01T00:00:00.000Z",
                revoked_at: null,
                view_count: 3,
                last_viewed_at: "2019-12-31T23:00:00.000Z",
                created_by_type: "human",
                created_by_id: "usr_placeholder_w3_01",
                created_at: "2019-12-31T00:00:00.000Z",
              },
            ],
          });
        }
        if (u.pathname === `/orgs/${ORG_ID}/rooms/${ROOM_B_ID}/threads` && method === "GET") {
          return Response.json({ threads: [] });
        }

        throw new Error(`Unexpected request: ${method} ${u.pathname}`);
      }),
    );

    await renderW3Page("share");
    await flushUi();
    expect(host.container.text()).toContain("Release Runbook (doc)");

    // Switch from Room A to Room B
    await changeSelectById(host.container, "w3-room-select", ROOM_B_ID);
    await flushUi();

    // Never queried Room A's art_doc_01 against Room B
    expect(requestedPaths).not.toContain(
      `GET /orgs/${ORG_ID}/rooms/${ROOM_B_ID}/collab/artifacts/art_doc_01/shares`,
    );

    // Share tab remains active (NOT disabled) and displays Room B's expired share badge without Revoke button
    expect(host.container.text()).not.toContain(
      "This W3 collaboration module is disabled by workspace feature flags.",
    );
    expect(host.container.text()).toContain("Room B Incident Postmortem (doc)");
    expect(host.container.text()).toContain("Expired");
    expect(host.container.text()).toContain("http");
    expect(host.container.text()).toContain("/v1/shares/expired-token-01");
    const revokeButtons = host.container
      .all()
      .filter((n) => n.tagName === "button" && n.text().trim() === "Revoke");
    expect(revokeButtons).toHaveLength(0);

    // Switch to Rich Artifacts tab to verify CRDT-linked doc displays collab_plain_text and review button gating
    await host.container.click("Rich Artifacts");
    await flushUi();
    expect(host.container.text()).toContain("Live CRDT postmortem text from Room B");
    expect(host.container.button("Publish").attributes.disabled).toBeUndefined();
    expect(host.container.button("Approve").attributes.disabled).toBeDefined();
  });

  it("renders media binary file input on unpublished media artifacts and hides it once published", async () => {
    const draftMedia = {
      ...SAMPLE_ARTIFACTS[4]!,
      id: "art_media_draft",
      review_status: "draft",
    };
    const publishedMedia = {
      ...SAMPLE_ARTIFACTS[4]!,
      id: "art_media_published",
      title: "Published Media PNG",
      review_status: "published",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith("/collab/docs")) return Response.json({ docs: [] });
        if (u.pathname.endsWith("/collab/artifacts")) {
          return Response.json({ artifacts: [draftMedia, publishedMedia] });
        }
        if (u.pathname.endsWith("/collab/artifacts/art_media_draft")) {
          return Response.json({ artifact: draftMedia, reviews: [], comments: [] });
        }
        if (u.pathname.endsWith("/collab/artifacts/art_media_published")) {
          return Response.json({ artifact: publishedMedia, reviews: [], comments: [] });
        }
        if (u.pathname.endsWith("/shares")) return Response.json({ shares: [] });
        if (u.pathname.endsWith("/threads")) return Response.json({ threads: [] });
        throw new Error(`Unexpected request: ${u.pathname}`);
      }),
    );

    await renderW3Page("artifacts");
    await flushUi();

    const fileInputDraft = host.container
      .all()
      .find((n) => n.tagName === "input" && n.attributes.id === "w3-media-upload");
    expect(fileInputDraft).toBeDefined();

    const pubBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Published Media PNG"));
    if (!pubBtn) throw new Error("Missing Published Media PNG button");
    const clickEvt = new Event("click", { bubbles: true });
    Object.defineProperty(clickEvt, "target", { value: pubBtn });
    await act(async () => {
      host.container.dispatchEvent(clickEvt);
    });
    await flushUi();

    const fileInputPublished = host.container
      .all()
      .find((n) => n.tagName === "input" && n.attributes.id === "w3-media-upload");
    expect(fileInputPublished).toBeUndefined();
  });
});
