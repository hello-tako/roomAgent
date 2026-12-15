import { expect, test } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const ORG_ID = "org_" + "1".repeat(32);
const ROOM_ID = "room_" + "2".repeat(32);
const USER_ID = "usr_" + "3".repeat(32);
const AGENT_ID = "emp_" + "4".repeat(32);

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;

const WORKSPACE = {
  id: ORG_ID,
  name: "Demo workspace",
  slug: "placeholder-workspace",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-session",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  user: {
    id: USER_ID,
    display_name: "An",
    email: "placeholder-user@kumiro.example",
    provider: "github",
  },
  workspaces: [WORKSPACE],
};

for (const width of VIEWPORTS) {
  test(`console login, onboarding, room turn-cap banner and board ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });

    let mode: "onboarding" | "room" = "onboarding";
    await page.route("**/orgs/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/rooms")) {
        return route.fulfill({
          json: {
            items:
              mode === "onboarding"
                ? []
                : [
                    {
                      id: ROOM_ID,
                      name: "Checkout",
                      department_id: null,
                      status: "active",
                      created_at: "2026-12-15T10:00:00.000Z",
                    },
                  ],
            next_cursor: null,
          },
        });
      }
      if (path.endsWith(`/rooms/${ROOM_ID}`)) {
        return route.fulfill({
          json: {
            room: {
              id: ROOM_ID,
              name: "Checkout",
              department_id: null,
              status: "active",
              created_at: "2026-12-15T10:00:00.000Z",
            },
            head_seq: 3,
            members: [
              {
                employee_id: AGENT_ID,
                display_name: "Claude Lead",
                status: "active",
                joined_at: "2026-12-15T10:00:00.000Z",
              },
            ],
            presence: [
              {
                employee_id: AGENT_ID,
                state: "online",
                active_work_count: 1,
              },
            ],
            task_counts: [{ state: "WORKING", n: 1 }],
            deliveries: [],
          },
        });
      }
      if (path.endsWith(`/rooms/${ROOM_ID}/events`)) {
        return route.fulfill({
          json: {
            head_seq: 3,
            events: [
              {
                event_id: "placeholder-evt-1",
                type: "message.created",
                seq: 1,
                data: {
                  actor_type: "human",
                  actor_id: USER_ID,
                  actor_name: "An",
                  body: "Review checkout race condition",
                  created_at: "2026-12-15T10:01:00.000Z",
                },
              },
              {
                event_id: "placeholder-evt-2",
                type: "message.created",
                seq: 2,
                data: {
                  actor_type: "employee",
                  actor_id: AGENT_ID,
                  actor_name: "Claude Lead",
                  body: "Checked lease coverage and drafted fix.",
                  created_at: "2026-12-15T10:02:00.000Z",
                },
              },
              {
                event_id: "placeholder-evt-3",
                type: "turn_cap_reached",
                seq: 3,
                data: {
                  actor_type: "system",
                  cooldown_until: "2026-12-15T10:15:00.000Z",
                },
              },
            ],
          },
        });
      }
      if (path.endsWith("/ops/board")) {
        return route.fulfill({
          json: {
            tasks: [
              {
                task_id: "placeholder-task-1",
                title: "Guard checkout",
                status: "WORKING",
                assignee_id: AGENT_ID,
                blocked_by: [],
              },
            ],
            next_offset: null,
          },
        });
      }
      if (path.endsWith("/ops/artifacts")) {
        return route.fulfill({ json: { artifacts: [] } });
      }
      if (path.endsWith("/tasks")) {
        return route.fulfill({
          json: {
            items: [
              {
                id: "placeholder-task-1",
                title: "Guard checkout",
                state: "WORKING",
                room_id: ROOM_ID,
                assignee_id: AGENT_ID,
                handoff_count: 0,
                pause_reason: null,
                updated_at: "2026-12-15T10:02:00.000Z",
              },
            ],
            next_cursor: null,
          },
        });
      }
      if (path.endsWith("/employees")) {
        return route.fulfill({
          json: {
            items: [
              {
                id: AGENT_ID,
                display_name: "Claude Lead",
                status: "active",
                created_at: "2026-12-15T10:00:00.000Z",
                online: true,
              },
            ],
            next_cursor: null,
          },
        });
      }
      return route.fulfill({ json: { items: [] } });
    });

    // 1. Login screen
    await page.goto("/app/login");
    await expect(page.locator("html")).toHaveAttribute("translate", "no");
    await expect(page.getByRole("button", { name: /GitHub/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Google/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "login").toBe(width);
    await auditPageA11y(page, `login @ ${width}px`);
    await page.screenshot({ path: info.outputPath(`login-${width}.png`), fullPage: true });

    // Seed session and locale for authenticated console views
    await page.evaluate((session) => {
      sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
      localStorage.setItem("kumiro_locale", "en");
    }, SESSION);

    // 2. Onboarding screen (0 rooms -> Connect wizard)
    await page.goto("/app/rooms");
    await expect(page.locator("html")).toHaveAttribute("translate", "no");
    await expect(page.locator("h1")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "onboarding").toBe(
      width,
    );
    await auditPageA11y(page, `onboarding @ ${width}px`);
    await page.screenshot({ path: info.outputPath(`onboarding-${width}.png`), fullPage: true });

    // 3. Console room with turn_cap_reached banner
    mode = "room";
    await page.goto(`/app/rooms/${ROOM_ID}`);
    await expect(page.locator("html")).toHaveAttribute("translate", "no");
    const banner = page.locator(".v8-turn-cap-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Agents paused, reply to continue");
    await expect(banner).toContainText("Resumes at");
    await expect(banner).not.toContainText("Các agent");
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "room").toBe(width);
    await auditPageA11y(page, `room @ ${width}px`);
    await page.screenshot({ path: info.outputPath(`room-turn-cap-${width}.png`), fullPage: true });

    // 4. Task board screen
    await page.goto("/app/tasks");
    await expect(page.locator("html")).toHaveAttribute("translate", "no");
    await expect(page.getByText("Guard checkout")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "board").toBe(width);
    await auditPageA11y(page, `board @ ${width}px`);
    await page.screenshot({ path: info.outputPath(`board-${width}.png`), fullPage: true });
  });
}
