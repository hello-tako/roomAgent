import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo, type WebSocketRoute } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;

const ORG_ID = "org_" + "1".repeat(32);
const ROOM_ID = "room_" + "2".repeat(32);
const USER_ID = "usr_" + "3".repeat(32);
const AGENT_1 = "emp_" + "4".repeat(32);
const AGENT_2 = "emp_" + "5".repeat(32);
const PLACEHOLDER_EMAIL = "placeholder-user@kumiro.example";

const ARTIFACTS_W0_DIR = fileURLToPath(new URL("../../../artifacts/w0", import.meta.url));
const MANIFEST_PATH = join(ARTIFACTS_W0_DIR, "manifest.json");

interface ScreenshotRecord {
  filename: string;
  viewport: number;
  route: string;
  size_bytes: number;
  sha256: string;
}

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

async function verifyAndCapture(
  page: Page,
  info: TestInfo,
  width: number,
  filename: string,
  route: string,
): Promise<void> {
  await expect(page.locator("html")).toHaveAttribute("translate", "no");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
    `horizontal overflow on ${route} at ${width}px`,
  ).toBe(width);

  const report = await auditPageA11y(page, `${route} @ ${width}px`);
  maxA11ySeriousOrCritical = Math.max(maxA11ySeriousOrCritical, report.seriousOrCritical.length);

  const artifactPath = join(ARTIFACTS_W0_DIR, filename);
  mkdirSync(ARTIFACTS_W0_DIR, { recursive: true });
  const pngBuffer = await page.screenshot({ path: artifactPath, fullPage: true });

  const testOutPath = info.outputPath(filename);
  mkdirSync(dirname(testOutPath), { recursive: true });
  writeFileSync(testOutPath, pngBuffer);

  const sha256 = createHash("sha256").update(pngBuffer).digest("hex");
  recordedScreenshots.push({
    filename,
    viewport: width,
    route,
    size_bytes: pngBuffer.byteLength,
    sha256,
  });
}

test.describe.serial("Gate 5 full UX journey across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W0_DIR, { recursive: true });
  });

  test.afterAll(() => {
    // Only overwrite the tracked manifest when all 5 viewports completed cleanly;
    // partial/filtered `--grep` runs leave existing manifest entries intact.
    const expectedCount = VIEWPORTS.length * 5;
    if (recordedScreenshots.length < expectedCount) return;
    const viewportOrder = new Map<number, number>(VIEWPORTS.map((v, idx) => [v, idx]));
    const sorted = [...recordedScreenshots].sort(
      (a, b) =>
        (viewportOrder.get(a.viewport) ?? 999) - (viewportOrder.get(b.viewport) ?? 999) ||
        a.filename.localeCompare(b.filename),
    );
    const manifest = {
      wave: "w0",
      viewports: [...VIEWPORTS],
      a11y: {
        serious_or_critical: maxA11ySeriousOrCritical,
      },
      screenshots: sorted,
    };
    const json = JSON.stringify(manifest, null, 2).replace(
      /"viewports": \[\s*([\s\S]*?)\s*\]/,
      `"viewports": [${VIEWPORTS.join(", ")}]`,
    );
    writeFileSync(MANIFEST_PATH, json + "\n", "utf8");
  });

  for (const width of VIEWPORTS) {
    test(`Gate 5 UX journey ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript(() => {
        if (!window.localStorage.getItem("kumiro_locale")) {
          window.localStorage.setItem("kumiro_locale", "en");
        }
      });

      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

      const now = "2026-12-15T10:00:00.000Z";
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();

      let roomRecord: {
        id: string;
        name: string;
        department_id: string | null;
        status: string;
        created_at: string;
      } | null = null;
      const employees: Array<{
        id: string;
        display_name: string;
        status: string;
        created_at: string;
        online: boolean;
      }> = [];
      const members: Array<{
        employee_id: string;
        display_name: string;
        status: string;
        joined_at: string;
      }> = [];
      const events: Array<{
        event_id: string;
        type: string;
        seq: number;
        data: Record<string, string | number | boolean | null>;
      }> = [];
      const deliveries: Array<{
        seq: number;
        event_id: string;
        employee_id: string;
        status: "delivered" | "seen" | "working" | "done" | "failed";
        updated_at: string;
      }> = [];
      let agent1Online = false;
      let activeSocket: WebSocketRoute | null = null;

      await page.routeWebSocket(/\/socket/, (ws) => {
        activeSocket = ws;
        ws.onMessage((raw) => {
          if (typeof raw !== "string") return;
          let parsed: { type?: string } | undefined;
          try {
            parsed = JSON.parse(raw) as { type?: string };
          } catch {
            return;
          }
          if (parsed?.type === "session.hello") {
            ws.send(
              JSON.stringify({
                v: 1,
                type: "session.ready",
                seq: 0,
                data: { user_id: USER_ID, actor_type: "human" },
              }),
            );
          } else if (parsed?.type === "ping") {
            ws.send(JSON.stringify({ v: 1, type: "pong", data: {} }));
          }
        });
        ws.onClose(() => {
          if (activeSocket === ws) activeSocket = null;
        });
      });

      await page.route("**/oauth/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();

        if (path === "/oauth/github/start" && method === "GET") {
          const returnTo = url.searchParams.get("return_to");
          const callbackUrl = returnTo
            ? new URL(returnTo)
            : new URL("/app/auth/callback", page.url());
          callbackUrl.searchParams.set("provider", "github");
          callbackUrl.searchParams.set("oauth", "ok");
          if (!callbackUrl.searchParams.get("next")) {
            callbackUrl.searchParams.set("next", "/app/rooms");
          }
          return route.fulfill({
            status: 302,
            headers: { location: callbackUrl.toString() },
          });
        }

        if (path === "/oauth/github/workspaces" && method === "GET") {
          return route.fulfill({
            json: {
              link_required: false,
              display_name: "An",
              workspaces: [],
              can_create: true,
            },
          });
        }

        if (path === "/oauth/github/workspace" && method === "POST") {
          const body = request.postDataJSON() as { name?: string } | null;
          const wsName = body?.name?.trim() || "First room";
          return route.fulfill({
            json: {
              workspace_id: ORG_ID,
              session_id: "placeholder-session-id",
              token: "placeholder-session",
              expires_at: expiresAt,
              token_type: "Bearer",
              workspace: { id: ORG_ID, name: wsName },
            },
          });
        }

        return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
      });

      await page.route("**/orgs/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();

        if (path === `/orgs/${ORG_ID}/me` && method === "GET") {
          return route.fulfill({
            json: {
              user_id: USER_ID,
              display_name: "An",
              email: PLACEHOLDER_EMAIL,
              session_id: "placeholder-session-id",
              expires_at: expiresAt,
              organization: { id: ORG_ID, name: "First room", status: "active" },
              owner: true,
              permissions: ["room.read", "room.message.send"],
            },
          });
        }

        if (path === `/orgs/${ORG_ID}/rooms` && method === "GET") {
          return route.fulfill({
            json: { items: roomRecord ? [roomRecord] : [], next_cursor: null },
          });
        }

        if (path === `/orgs/${ORG_ID}/rooms` && method === "POST") {
          const body = request.postDataJSON() as { name?: string; department_id?: string | null };
          roomRecord = {
            id: ROOM_ID,
            name: body?.name?.trim() || "First room",
            department_id: body?.department_id ?? null,
            status: "active",
            created_at: now,
          };
          return route.fulfill({
            json: {
              id: roomRecord.id,
              name: roomRecord.name,
              department_id: roomRecord.department_id,
            },
          });
        }

        if (path === `/orgs/${ORG_ID}/employees` && method === "GET") {
          return route.fulfill({ json: { items: employees, next_cursor: null } });
        }

        if (path === `/orgs/${ORG_ID}/employees` && method === "POST") {
          const body = request.postDataJSON() as { display_name?: string };
          const id = employees.length === 0 ? AGENT_1 : AGENT_2;
          const emp = {
            id,
            display_name:
              body?.display_name ?? (employees.length === 0 ? "Claude Code" : "Codex CLI"),
            status: "active",
            created_at: now,
            online: id === AGENT_1 ? agent1Online : false,
          };
          employees.push(emp);
          return route.fulfill({
            json: { id: emp.id, display_name: emp.display_name, status: "active" },
          });
        }

        if (
          /^\/orgs\/[^/]+\/employees\/[^/]+\/(roles|runtime-bindings)$/.test(path) &&
          method === "POST"
        ) {
          return route.fulfill({ json: { ok: true } });
        }

        if (path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/members` && method === "POST") {
          const body = request.postDataJSON() as { employee_id: string };
          const emp = employees.find((e) => e.id === body.employee_id);
          const duplicate = members.some((m) => m.employee_id === body.employee_id);
          if (!duplicate) {
            members.push({
              employee_id: body.employee_id,
              display_name: emp?.display_name ?? body.employee_id,
              status: "active",
              joined_at: now,
            });
          }
          return route.fulfill({
            json: { room_id: ROOM_ID, employee_id: body.employee_id, duplicate },
          });
        }

        if (path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}` && method === "GET") {
          return route.fulfill({
            json: {
              room: roomRecord ?? {
                id: ROOM_ID,
                name: "First room",
                department_id: null,
                status: "active",
                created_at: now,
              },
              head_seq: events.length,
              members,
              presence: agent1Online
                ? [{ employee_id: AGENT_1, state: "online", active_work_count: 0 }]
                : [],
              task_counts: [],
              deliveries,
            },
          });
        }

        if (path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/events` && method === "GET") {
          const after = Number(url.searchParams.get("after") ?? "0");
          return route.fulfill({
            json: {
              head_seq: events.length,
              events: events.filter((e) => e.seq > after),
            },
          });
        }

        if (path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/messages` && method === "POST") {
          const body = request.postDataJSON() as { body: string };
          const createdAt = new Date().toISOString();
          const humanEvent = {
            event_id: "placeholder-evt-1",
            type: "message.created",
            seq: 1,
            data: {
              actor_type: "human",
              actor_id: USER_ID,
              actor_name: "An",
              body: body.body,
              created_at: createdAt,
            },
          };
          events.push(humanEvent);

          await route.fulfill({ json: { event: humanEvent, duplicate: false } });

          // Simulate agent seeing the human message and replying over the room socket.
          const agent1Member = members.find((m) => m.employee_id === AGENT_1);
          const agentReplyCreatedAt = new Date().toISOString();
          const replyData = {
            actor_type: "employee",
            actor_id: AGENT_1,
            actor_name: agent1Member?.display_name ?? "Claude Code",
            body: "Placeholder agent online — task acknowledged.",
            created_at: agentReplyCreatedAt,
          };
          const agentEvent = {
            event_id: "placeholder-evt-2",
            type: "message.created",
            seq: 2,
            data: replyData,
          };
          deliveries.push({
            seq: 1,
            event_id: humanEvent.event_id,
            employee_id: AGENT_1,
            status: "seen",
            updated_at: agentReplyCreatedAt,
          });
          events.push(agentEvent);

          setTimeout(() => {
            activeSocket?.send(
              JSON.stringify({
                v: 1,
                type: "delivery.updated",
                event_id: "placeholder-dlv-1",
                seq: 1,
                ts: agentReplyCreatedAt,
                data: {
                  seq: 1,
                  employee_id: AGENT_1,
                  status: "seen",
                },
              }),
            );
            activeSocket?.send(
              JSON.stringify({
                v: 1,
                type: "message.created",
                event_id: agentEvent.event_id,
                seq: 2,
                ts: agentReplyCreatedAt,
                data: replyData,
              }),
            );
          }, 40);
          return;
        }

        if (path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/ops/board` && method === "GET") {
          return route.fulfill({ json: { tasks: [], next_offset: null } });
        }

        if (path === `/orgs/${ORG_ID}/rooms/${ROOM_ID}/ops/artifacts` && method === "GET") {
          return route.fulfill({ json: { artifacts: [] } });
        }

        return route.fulfill({ json: { items: [] } });
      });

      let loginToFirstAgentSteps = 0;
      let signupToFirstReplySteps = 0;
      let nextAgentSteps = 0;

      // Step 1: /app/signup
      await page.goto("/app/signup");
      const githubButton = page.getByRole("button", { name: "Sign in with GitHub" });
      await expect(githubButton).toBeVisible();
      await verifyAndCapture(page, info, width, `gate5-step1-signup-${width}.png`, "/app/signup");

      // Step 2: OAuth fixture -> /app/auth/callback -> /app/onboarding
      await githubButton.click();
      loginToFirstAgentSteps += 1;
      signupToFirstReplySteps += 1;

      await expect(page).toHaveURL(/\/app\/onboarding/);
      await expect(page.getByText(/02 \/ 03/)).toBeVisible();
      await expect(page.getByLabel("Room name")).toHaveValue("First room");
      const claudeCodeButton = page.getByRole("button", { name: "Claude Code", exact: true });
      await expect(claudeCodeButton).toBeVisible();
      await verifyAndCapture(
        page,
        info,
        width,
        `gate5-step2-onboarding-${width}.png`,
        "/app/onboarding",
      );

      // Step 3: Click "Claude Code" -> /app/rooms/:roomId/connect -> agent connects
      await claudeCodeButton.click();
      loginToFirstAgentSteps += 1;
      signupToFirstReplySteps += 1;

      await expect(page).toHaveURL(new RegExp(`/app/rooms/${ROOM_ID}/connect$`));
      await expect(page.locator(".methods h1")).toHaveText("Claude Code");
      await expect(page.getByRole("status")).toHaveText("Waiting for the agent to connect");

      agent1Online = true;
      await expect(page.getByRole("status")).toHaveText("Connected", { timeout: 10_000 });
      await verifyAndCapture(
        page,
        info,
        width,
        `gate5-step3-agent-connected-${width}.png`,
        `/app/rooms/${ROOM_ID}/connect`,
      );

      // Step 4: Click "Enter room →" -> live Room screen
      await page.getByRole("link", { name: /Enter room/ }).click();
      loginToFirstAgentSteps += 1;
      signupToFirstReplySteps += 1;

      await expect(page).toHaveURL(new RegExp(`/app/rooms/${ROOM_ID}$`));
      await expect(page.locator("#chat > small")).toHaveText("Live");
      await expect(page.locator(".roster")).toContainText("Online");
      expect(loginToFirstAgentSteps).toBeLessThanOrEqual(3);

      // Step 5: Send message & verify delivery.updated (Seen) + agent reply
      const composer = page.locator('textarea[aria-label="Message the room"]');
      const sendButton = page.locator('button[aria-label="Send"]');
      await composer.fill("Verify checkout order flow");
      await sendButton.click();
      signupToFirstReplySteps += 1;

      const log = page.locator('div[role="log"]');
      await expect(log).toContainText("Verify checkout order flow");
      await expect(log).toContainText("Placeholder agent online — task acknowledged.");
      await expect(log).toContainText("Seen");
      expect(signupToFirstReplySteps).toBeLessThanOrEqual(4);
      await verifyAndCapture(
        page,
        info,
        width,
        `gate5-step4-agent-reply-${width}.png`,
        `/app/rooms/${ROOM_ID}`,
      );

      // Step 6: Add second agent ("Codex CLI")
      await page.getByRole("link", { name: "+ Add agent" }).click();
      nextAgentSteps += 1;

      await expect(page).toHaveURL(new RegExp(`/app/rooms/${ROOM_ID}/connect$`));
      await expect(page.getByText(/01 \/ 02/)).toBeVisible();
      const codexCliButton = page.getByRole("button", { name: "Codex CLI", exact: true });
      await expect(codexCliButton).toBeVisible();

      await codexCliButton.click();
      nextAgentSteps += 1;

      await expect(page.locator(".methods h1")).toHaveText("Codex CLI");
      await expect(page.locator(".methods code")).toContainText("codex mcp add kumiro");
      expect(nextAgentSteps).toBeLessThanOrEqual(2);
      await verifyAndCapture(
        page,
        info,
        width,
        `gate5-step5-second-agent-${width}.png`,
        `/app/rooms/${ROOM_ID}/connect`,
      );

      expect(pageErrors).toEqual([]);
    });
  }
});
