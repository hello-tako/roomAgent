import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "3".repeat(32);
const ROOM_ID = "room_" + "6".repeat(32);
const USER_ID = "usr_" + "7".repeat(32);

const ARTIFACTS_W3_DIR = fileURLToPath(new URL("../../../artifacts/w3", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W3_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W3 Org",
  slug: "placeholder-w3-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w3-session",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  user: {
    id: USER_ID,
    display_name: "Placeholder Lead",
    email: "placeholder-lead@kumiro.example",
    provider: "github",
  },
  workspaces: [WORKSPACE],
};

const BASE_DOC = {
  id: "doc_placeholder_01",
  org_id: ORG_ID,
  room_id: ROOM_ID,
  title: "W3 CRDT Spec",
  yjs_state_b64: "AQID",
  yjs_sv_b64: "AA==",
  plain_text: "Initial collaborative CRDT text.",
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
      actor_id: USER_ID,
      display_name: "Placeholder Lead",
      color: "#2de2c4",
      anchor: 10,
      head: 10,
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
      anchor: 28,
      head: 28,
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
    content: { markdown: "# Release Runbook\n\nVerify migrations 0070-0079 and exports." },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: null,
    review_status: "in_review",
    current_version: 1,
    created_by_type: "human",
    created_by_id: USER_ID,
    created_at: "2026-12-16T00:00:00.000Z",
    updated_at: "2026-12-16T00:00:00.000Z",
  },
  {
    id: "art_board_02",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "board",
    title: "Launch Board",
    doc_id: null,
    content: {
      columns: [
        { id: "todo", title: "To Do", cards: [{ id: "c1", title: "Audit CRDT sync" }] },
        { id: "done", title: "Done", cards: [{ id: "c2", title: "Apply D1 migrations" }] },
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
    title: "CRDT Sync Patch",
    doc_id: null,
    content: {
      file_path: "apps/api/src/w3-crdt-collab.ts",
      diff: "@@ -1,2 +1,3 @@\n+export const syncVersion = 3;",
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
    title: "System Canvas",
    doc_id: null,
    content: {
      nodes: [
        { id: "n1", type: "rect", label: "RoomDO" },
        { id: "n2", type: "diagram", label: "R2 Bucket" },
      ],
      edges: [{ from: "n1", to: "n2", label: "exports" }],
    },
    r2_key: null,
    mime_type: null,
    byte_size: null,
    sha256: null,
    linked_pr_url: null,
    review_status: "approved",
    current_version: 1,
    created_by_type: "human",
    created_by_id: USER_ID,
    created_at: "2026-12-16T00:03:00.000Z",
    updated_at: "2026-12-16T00:03:00.000Z",
  },
  {
    id: "art_media_05",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    kind: "media",
    title: "Architecture Asset",
    doc_id: null,
    content: {
      filename: "diagram.png",
      caption: "W3 architecture preview",
      mime_type: "image/png",
    },
    r2_key: "w3/org/room/art_media_05/diagram.png",
    mime_type: "image/png",
    byte_size: 2048,
    sha256: "deadbeef12345678",
    linked_pr_url: null,
    review_status: "published",
    current_version: 1,
    created_by_type: "human",
    created_by_id: USER_ID,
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
        B1: "Units",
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
    created_by_id: USER_ID,
    created_at: "2026-12-16T00:05:00.000Z",
    updated_at: "2026-12-16T00:05:00.000Z",
  },
];

type ScreenshotRecord = {
  filename: string;
  viewport: number;
  route: string;
  size_bytes: number;
  sha256: string;
};

type W3Manifest = {
  wave: "w3";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  let existing: W3Manifest | null = null;
  if (existsSync(MANIFEST_PATH)) {
    try {
      existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W3Manifest;
    } catch {
      existing = null;
    }
  }
  const byFilename = new Map<string, ScreenshotRecord>();
  for (const s of existing?.screenshots ?? []) {
    byFilename.set(s.filename, s);
  }
  for (const s of recordedScreenshots) {
    byFilename.set(s.filename, s);
  }
  const viewportOrder = new Map<number, number>(VIEWPORTS.map((v, idx) => [v, idx]));
  const sorted = Array.from(byFilename.values()).sort(
    (a, b) =>
      (viewportOrder.get(a.viewport) ?? 999) - (viewportOrder.get(b.viewport) ?? 999) ||
      a.filename.localeCompare(b.filename),
  );
  const previousViolations = existing?.a11y?.serious_or_critical ?? 0;
  const manifest: W3Manifest = {
    wave: "w3",
    viewports: [...VIEWPORTS],
    a11y: { serious_or_critical: Math.max(previousViolations, maxA11ySeriousOrCritical) },
    screenshots: sorted,
  };
  const json = JSON.stringify(manifest, null, 2).replace(
    /"viewports": \[\s*([\s\S]*?)\s*\]/,
    `"viewports": [${VIEWPORTS.join(", ")}]`,
  );
  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, json + "\n", "utf8");
}

test.describe.serial("W3 collab & rich artifacts console UI across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W3_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W3 collab flows, contrast, overflow, and a11y at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      const capturedRequests: Array<{ method: string; path: string; body: unknown }> = [];

      await page.route("**/orgs/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const path = url.pathname;
        const method = req.method();
        const rawBody = req.postData();
        const body = rawBody ? (JSON.parse(rawBody) as unknown) : null;
        capturedRequests.push({ method, path, body });

        if (path.endsWith("/me")) {
          return route.fulfill({
            json: {
              user_id: USER_ID,
              display_name: "Placeholder Lead",
              session_id: "hs_placeholder_w3",
              expires_at: SESSION.expiresAt,
              organization: WORKSPACE,
              owner: true,
              permissions: ["organization.policy.manage"],
            },
          });
        }
        if (path.endsWith("/rooms")) {
          return route.fulfill({
            json: {
              items: [
                {
                  id: ROOM_ID,
                  name: "w3-collab-studio",
                  department_id: null,
                  status: "active",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
              next_cursor: null,
            },
          });
        }
        if (path.endsWith("/collab/docs") && method === "GET") {
          return route.fulfill({ json: { docs: [BASE_DOC] } });
        }
        if (path.endsWith("/collab/docs/doc_placeholder_01") && method === "GET") {
          return route.fulfill({ json: { doc: BASE_DOC, cursors: BASE_DOC.cursors } });
        }
        if (path.endsWith("/collab/docs/doc_placeholder_01/versions") && method === "GET") {
          return route.fulfill({
            json: {
              versions: [
                {
                  id: "snap_01",
                  doc_id: "doc_placeholder_01",
                  org_id: ORG_ID,
                  room_id: ROOM_ID,
                  version: 1,
                  yjs_state_b64: "AQ==",
                  plain_text: "Baseline v1 spec",
                  actor_type: "human",
                  actor_id: USER_ID,
                  restored_from_version: null,
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/collab/docs/doc_placeholder_01/awareness") && method === "POST") {
          return route.fulfill({ json: { cursors: BASE_DOC.cursors } });
        }
        if (path.endsWith("/collab/docs/doc_placeholder_01/sync") && method === "POST") {
          const td = (body as { text_delta?: { insert?: string } }).text_delta;
          return route.fulfill({
            json: {
              doc: {
                ...BASE_DOC,
                version: 3,
                plain_text: td?.insert ?? "",
              },
            },
          });
        }
        if (path.endsWith("/collab/docs/doc_placeholder_01/restore") && method === "POST") {
          return route.fulfill({
            json: {
              doc: {
                ...BASE_DOC,
                version: 4,
                plain_text: "Baseline v1 spec",
              },
            },
          });
        }
        if (path.endsWith("/collab/artifacts") && method === "GET") {
          return route.fulfill({ json: { artifacts: SAMPLE_ARTIFACTS } });
        }
        if (path.match(/\/collab\/artifacts\/art_[^/]+$/) && method === "GET") {
          const id = path.split("/").at(-1);
          const found = SAMPLE_ARTIFACTS.find((a) => a.id === id) ?? SAMPLE_ARTIFACTS[0]!;
          return route.fulfill({
            json: {
              artifact: found,
              reviews: [],
              comments: [
                {
                  id: "cmt_01",
                  artifact_id: found.id,
                  org_id: ORG_ID,
                  room_id: ROOM_ID,
                  anchor_kind: "line",
                  anchor_ref: "L14",
                  body: "Confirm deterministic export bytes.",
                  resolved: false,
                  resolved_by: null,
                  resolved_at: null,
                  author_type: "employee",
                  author_id: "emp_placeholder_claude",
                  created_at: "2026-12-16T00:02:00.000Z",
                  updated_at: "2026-12-16T00:02:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/collab/artifacts/art_doc_01/review") && method === "POST") {
          return route.fulfill({
            json: {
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
                reviewer_id: USER_ID,
                note: (body as { note?: string }).note ?? null,
                created_at: "2026-12-16T00:10:00.000Z",
              },
            },
          });
        }
        if (
          path.endsWith("/collab/artifacts/art_doc_01/comments/cmt_01/resolve") &&
          method === "POST"
        ) {
          return route.fulfill({
            json: {
              comment: {
                id: "cmt_01",
                artifact_id: "art_doc_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                anchor_kind: "line",
                anchor_ref: "L14",
                body: "Confirm deterministic export bytes.",
                resolved: true,
                resolved_by: USER_ID,
                resolved_at: "2026-12-16T00:12:00.000Z",
                author_type: "employee",
                author_id: "emp_placeholder_claude",
                created_at: "2026-12-16T00:02:00.000Z",
                updated_at: "2026-12-16T00:12:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/threads") && method === "GET") {
          return route.fulfill({
            json: {
              threads: [
                {
                  id: "thr_01",
                  org_id: ORG_ID,
                  room_id: ROOM_ID,
                  root_event_seq: 12,
                  title: "CRDT Convergence Review",
                  linked_task_id: "tsk_placeholder_01",
                  summary_text: null,
                  summarized_at: null,
                  message_count: 1,
                  created_by_type: "human",
                  created_by_id: USER_ID,
                  created_at: "2026-12-16T00:00:00.000Z",
                  updated_at: "2026-12-16T00:00:00.000Z",
                  messages: [],
                },
              ],
            },
          });
        }
        if (path.endsWith("/threads/thr_01") && method === "GET") {
          return route.fulfill({
            json: {
              thread: {
                id: "thr_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                root_event_seq: 12,
                title: "CRDT Convergence Review",
                linked_task_id: "tsk_placeholder_01",
                summary_text: null,
                summarized_at: null,
                message_count: 1,
                created_by_type: "human",
                created_by_id: USER_ID,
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
                  body: "Merged two concurrent Yjs state vectors cleanly.",
                  linked_task_id: "tsk_placeholder_01",
                  created_at: "2026-12-16T00:01:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/threads/thr_01/replies") && method === "POST") {
          return route.fulfill({
            status: 201,
            json: {
              message: {
                id: "msg_02",
                thread_id: "thr_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                author_type: "human",
                author_id: USER_ID,
                body: (body as { body: string }).body,
                linked_task_id: (body as { linked_task_id?: string }).linked_task_id ?? null,
                created_at: "2026-12-16T00:05:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/threads/thr_01/summarize") && method === "POST") {
          return route.fulfill({
            json: {
              thread: {
                id: "thr_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                root_event_seq: 12,
                title: "CRDT Convergence Review",
                linked_task_id: "tsk_placeholder_01",
                summary_text:
                  "Participants: Placeholder Lead, Claude Architect. Linked tasks: tsk_placeholder_01, tsk_placeholder_02. Decision: Ready to publish.",
                summarized_at: "2026-12-16T00:06:00.000Z",
                message_count: 2,
                created_by_type: "human",
                created_by_id: USER_ID,
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:06:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/collab/artifacts/art_doc_01/export") && method === "GET") {
          return route.fulfill({
            status: 200,
            headers: { "content-type": "application/pdf" },
            body: "%PDF-1.4\n%%EOF",
          });
        }
        if (path.endsWith("/shares") && method === "GET") {
          return route.fulfill({ json: { shares: [] } });
        }
        if (path.endsWith("/shares") && method === "POST") {
          return route.fulfill({
            status: 201,
            json: {
              share_token: "placeholder-shr-e2e-01",
              share_path: "/v1/shares/placeholder-shr-e2e-01",
              share: {
                id: "shr_e2e_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                artifact_id: "art_doc_01",
                allow_export: true,
                has_password: false,
                expires_at: "2026-12-17T00:00:00.000Z",
                revoked_at: null,
                view_count: 0,
                last_viewed_at: null,
                created_by_type: "human",
                created_by_id: USER_ID,
                created_at: "2026-12-16T00:10:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/collab/shares/shr_e2e_01/revoke") && method === "POST") {
          return route.fulfill({
            json: {
              share: {
                id: "shr_e2e_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                artifact_id: "art_doc_01",
                allow_export: true,
                has_password: false,
                expires_at: "2026-12-17T00:00:00.000Z",
                revoked_at: "2026-12-16T00:15:00.000Z",
                view_count: 0,
                last_viewed_at: null,
                created_by_type: "human",
                created_by_id: USER_ID,
                created_at: "2026-12-16T00:10:00.000Z",
              },
            },
          });
        }
        return route.fulfill({ json: { items: [], next_cursor: null } });
      });

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      // 1. Live Doc (CRDT)
      await page.goto("/app/collab");
      await expect(
        page.getByRole("heading", { name: "Collaboration & Rich Artifacts" }),
      ).toBeVisible();
      await expect(page.getByText("Claude Architect")).toBeVisible();

      expect(await page.evaluate(() => document.documentElement.scrollWidth), "doc overflow").toBe(
        width,
      );
      const a11yDoc = await auditPageA11y(page, `w3-doc-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yDoc.seriousOrCritical.length,
      );

      // Verify light/dark theme token contrast separation
      const themeContrast = await page.evaluate(() => {
        const root = document.documentElement;
        const h1 = document.querySelector("h1")!;
        const darkBg = getComputedStyle(document.body).backgroundColor;
        const darkText = getComputedStyle(h1).color;
        root.setAttribute("data-theme", "light");
        const lightBg = getComputedStyle(document.body).backgroundColor;
        const lightText = getComputedStyle(h1).color;
        root.setAttribute("data-theme", "dark");
        return { darkBg, darkText, lightBg, lightText };
      });
      expect(themeContrast.darkBg).not.toBe(themeContrast.darkText);
      expect(themeContrast.lightBg).not.toBe(themeContrast.lightText);

      // Capture canonical viewport screenshot on /app/collab
      const collabShot = await page.screenshot({
        path: resolve(ARTIFACTS_W3_DIR, `w3-collab-${width}.png`),
        fullPage: true,
      });
      writeFileSync(info.outputPath(`w3-collab-${width}.png`), collabShot);
      recordedScreenshots.push({
        filename: `w3-collab-${width}.png`,
        viewport: width,
        route: "/app/collab",
        size_bytes: collabShot.byteLength,
        sha256: createHash("sha256").update(collabShot).digest("hex"),
      });

      await page.getByLabel("CRDT Document Content").fill("Updated CRDT text in Playwright.");
      await page.getByRole("button", { name: "Save / Sync Update" }).click();
      await expect(page.getByText("v3", { exact: true })).toBeVisible();

      // 2. Rich Artifacts tab
      await page.getByRole("tab", { name: "Rich Artifacts" }).click();
      await expect(page.getByText("Token Budget Sheet")).toBeVisible();
      await expect(page.getByText("CRDT Sync Patch")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        "artifacts overflow",
      ).toBe(width);
      const a11yArt = await auditPageA11y(page, `w3-artifacts-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yArt.seriousOrCritical.length,
      );

      await page.getByRole("button", { name: "Approve", exact: true }).click();
      const approveReq = capturedRequests.find(
        (r) => r.method === "POST" && r.path.endsWith("/collab/artifacts/art_doc_01/review"),
      );
      expect(approveReq?.body).toEqual({ action: "approve" });

      await page.getByRole("button", { name: "Resolve" }).click();
      await expect(page.getByText("Resolved", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: /Token Budget Sheet/ }).click();
      await expect(page.getByText("200", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Show Formulas" }).click();
      await expect(page.getByText("=SUM(B2:B3)", { exact: true })).toBeVisible();

      // 3. Threads tab
      await page.getByRole("tab", { name: "Threads" }).click();
      await expect(page.getByRole("heading", { name: "CRDT Convergence Review" })).toBeVisible();
      await page.getByLabel("Reply Message").fill("Verified 5-viewport layout.");
      await page.getByLabel("Link Task ID (optional)").fill("tsk_placeholder_02");
      await page.getByRole("button", { name: "Send Reply" }).click();
      await page.getByRole("button", { name: "Summarize Thread" }).click();
      await expect(page.getByText("Thread Summary")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        "threads overflow",
      ).toBe(width);
      const a11yThreads = await auditPageA11y(page, `w3-threads-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yThreads.seriousOrCritical.length,
      );

      // 4. Share & Export tab
      await page.getByRole("tab", { name: "Share & Export" }).click();
      await expect(page.getByRole("button", { name: "Export PDF" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Export Markdown" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Export ZIP" })).toBeVisible();
      await page.getByRole("button", { name: "Export PDF" }).click();
      await page.getByRole("button", { name: "Create Share Link" }).click();
      await expect(page.getByText("/v1/shares/placeholder-shr-e2e-01").first()).toBeVisible();
      await page.getByRole("button", { name: "Revoke" }).click();
      await expect(page.getByText("Revoked", { exact: true })).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        "share overflow",
      ).toBe(width);
      const a11yShare = await auditPageA11y(page, `w3-share-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yShare.seriousOrCritical.length,
      );
    });
  }
});
