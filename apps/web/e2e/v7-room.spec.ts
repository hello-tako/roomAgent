import { expect, test } from "@playwright/test";

const orgId = "org_" + "1".repeat(32),
  roomId = "room_" + "2".repeat(32);
const roomPath = `/app/rooms/${roomId}`;
const employee = "emp_" + "3".repeat(32),
  human = "usr_" + "4".repeat(32);
const now = new Date().toISOString();
const session = {
  orgId,
  token: "placeholder-session",
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  user: { id: human, provider: "github", display_name: "An", email: "placeholder-user" },
  workspaces: [
    { id: orgId, name: "Tạp chí Gió", slug: "placeholder-studio", status: "active", role: "owner" },
  ],
};

for (const width of [375, 390, 430, 1280])
  test(`V7 room and onboarding at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.stack ?? e.message));
    await page.routeWebSocket(/\/socket/, (ws) =>
      ws.onMessage(() =>
        ws.send(
          JSON.stringify({
            v: 1,
            type: "session.ready",
            seq: 1,
            data: { user_id: human, actor_type: "human" },
          }),
        ),
      ),
    );
    const version = {
      version: 1,
      seq: 1,
      actor_id: employee,
      sha256: "a".repeat(64),
      approved_by: null as string | null,
      review: null as string | null,
    };
    const artifact = {
      id: "art_" + "5".repeat(32),
      title: "Đảo mùa gió",
      type: "document",
      seq: 1,
      canonical_version: 1,
      approved_version: null,
      regions: [{ id: "placeholder-region", text: "Bản thảo đầu tiên" }],
      proposals: [],
      versions: [version],
    };
    const room = { id: roomId, name: "Tạp chí Gió", status: "active" };
    const events = [
      {
        event_id: "placeholder-event",
        type: "message.created",
        seq: 1,
        data: { actor_type: "employee", actor_id: employee, body: "Chào buổi sáng", at: now },
      },
    ];
    let taskStatus = "WORKING";
    let denyMove = true;
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const respond = (json: unknown) => route.fulfill({ json });
      if (!path.startsWith("/orgs/") && !path.startsWith("/v1/"))
        return url.origin === "http://127.0.0.1:5197" ? route.continue() : route.abort();
      if (path.endsWith("/rooms")) return respond({ items: [room], next_cursor: null });
      if (path.endsWith(roomId))
        return respond({
          room,
          head_seq: 1,
          task_counts: [],
          members: [
            { employee_id: employee, display_name: "Mây", status: "active", joined_at: now },
          ],
          presence: [
            {
              employee_id: employee,
              state: "online",
              active_work_count: 1,
              last_heartbeat_at: now,
            },
          ],
          deliveries: [
            {
              seq: 1,
              event_id: "placeholder-event",
              employee_id: employee,
              status: "seen",
              updated_at: now,
            },
          ],
        });
      if (path.endsWith("/events"))
        return respond({
          head_seq: events.length,
          events: events.slice(Number(url.searchParams.get("after"))),
        });
      if (path.endsWith("/messages")) {
        const event = {
          event_id: "placeholder-reply",
          type: "message.created",
          seq: 2,
          data: {
            actor_type: "human",
            actor_id: human,
            body: request.postDataJSON().body,
            at: now,
          },
        };
        events.push(event);
        return respond({ event, duplicate: false });
      }
      if (path.endsWith("/ops/board/placeholder-task")) {
        if (denyMove)
          return route.fulfill({
            status: 403,
            json: { error: { code: "FORBIDDEN", message: "Room role cannot move this task" } },
          });
        taskStatus = request.postDataJSON().status;
        return respond({ task_id: "placeholder-task", status: taskStatus });
      }
      if (path.endsWith("/ops/board"))
        return respond({
          tasks: [
            {
              task_id: "placeholder-task",
              title: "Phác thảo bìa",
              status: taskStatus,
              rank: 1,
              assignee_id: employee,
              due_at: now,
              blocked_by: [],
              depends_on: [],
            },
          ],
          next_offset: null,
        });
      if (path.endsWith("/ops/artifacts")) return respond({ artifacts: [artifact] });
      if (path.endsWith(artifact.id)) return respond({ artifact });
      if (path.endsWith("/versions/1"))
        return respond({
          version,
          regions: artifact.regions,
          type: artifact.type,
          title: artifact.title,
        });
      if (path.endsWith("/review")) {
        version.review = request.postDataJSON().verdict;
        return respond({ version });
      }
      if (path.endsWith("/approve")) {
        expect(request.postDataJSON().sha256).toBe(version.sha256);
        version.approved_by = human;
        return respond({ version });
      }
      if (path.endsWith("/employees"))
        return respond({ id: "emp_" + "6".repeat(32), display_name: "Sóng", status: "active" });
      if (path.endsWith("/join-codes"))
        return respond({ code: "placeholder-code", expires_at: session.expiresAt });
      if (/\/(roles|members|runtime-bindings)$/.test(path)) return respond({});
      return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    });
    const capture = async (name: string) => {
      const sizes = await page.evaluate(() => [
        document.documentElement.scrollWidth,
        document.documentElement.clientWidth,
      ]);
      expect(sizes, name).toEqual([width, width]);
      await page.screenshot({
        path: info.outputPath(`${name}-${width}.png`),
        fullPage: true,
        animations: "disabled",
      });
    };
    await page.goto("/app/login");
    await expect(page.locator('meta[name="kumiro-ui"]')).toHaveAttribute("content", "v7");
    await expect(page.locator('meta[name="google" i][content="notranslate" i]')).toHaveCount(0);
    await expect(page.locator(".v7 #login")).toBeVisible();
    await capture("login");
    await page.evaluate(
      (s) => sessionStorage.setItem("kumiro.session.v1", JSON.stringify(s)),
      session,
    );
    await page.goto(roomPath);
    await expect(page.locator(".roster")).toContainText("Mây");
    await expect(page.locator("#chat")).toContainText("Chào buổi sáng");
    const roomLabel = page.locator("#room .title strong");
    const switchLanguage = async (lang: "vi" | "en") => {
      await page.getByRole("button", { name: lang.toUpperCase(), exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      await expect(page.locator(".v7")).toHaveAttribute("lang", lang);
      await expect(roomLabel).toHaveText(lang === "vi" ? "Phòng riêng" : "Private room");
    };
    await expect(roomLabel).toBeVisible();
    expect(await roomLabel.evaluate((el) => !el.closest('[translate="no" i], .notranslate'))).toBe(
      true,
    );
    if (width >= 900) {
      await expect(page.locator("#tasks")).toContainText("Phác thảo bìa");
      await expect(page.locator("#artifacts")).toContainText(artifact.title);
    }
    for (const lang of ["vi", "en"] as const) {
      await switchLanguage(lang);
      await expect(page.locator("#chat textarea")).toBeVisible();
      await capture(`room-${lang}`);
    }

    // Mimic a page translator replacing a React text node before a locale rerender.
    await roomLabel.evaluate((el) => {
      const translated = document.createElement("font");
      translated.textContent = "Salle privée";
      el.replaceChildren(translated);
    });
    await expect(roomLabel).toHaveText("Salle privée");
    await switchLanguage("vi");
    await page.locator("#chat textarea").fill("Hẹn gặp lại");
    await page.locator("#chat button[type=submit]").click();
    await expect.poll(() => events.length).toBe(2);
    await expect(page.locator("#chat")).toContainText("Hẹn gặp lại");
    await page.locator("#chat textarea").fill("Draft stays here");
    if (width < 900) {
      await page.locator(".tabs button").nth(1).click();
      await page.locator(".tabs button").nth(0).click();
    }
    await expect(page.locator("#chat textarea")).toHaveValue("Draft stays here");
    await page.locator("#chat textarea").fill("");
    await switchLanguage("en");
    await expect(page.getByTestId("error-boundary")).toHaveCount(0);
    if (width < 900) await page.locator(".tabs button").nth(1).click();
    await expect(page.locator("#tasks")).toContainText("Phác thảo bìa");
    await capture("board-en");
    const move = page.getByRole("combobox", { name: "Move Phác thảo bìa", exact: true });
    await expect(page.getByRole("region", { name: "BLOCKED", exact: true })).toBeVisible();
    await move.selectOption("REVIEW");
    await expect(page.getByRole("alert")).toContainText("Room role cannot move this task");
    await expect(move).toHaveValue("WORKING");
    if (width >= 900) {
      await page
        .locator(".v8-board-card")
        .filter({ hasText: "Phác thảo bìa" })
        .dragTo(page.getByRole("region", { name: "REVIEW", exact: true }));
      await expect(move).toHaveValue("WORKING");
    }
    denyMove = false;
    await move.selectOption("REVIEW");
    await expect(move).toHaveValue("REVIEW");
    await capture("board-confirmed");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(page.locator("#tasks")).toContainText("Phác thảo bìa");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (width < 900) await page.locator(".tabs button").nth(2).click();
    await expect(page.locator("#artifacts")).toContainText(artifact.title);
    await page.locator(".review .start").click();
    await page.locator(".review textarea").fill("Ready for review");
    await capture("review-en");
    await page.locator(".review .pass").click();
    await expect.poll(() => version.review).toBe("PASS");
    await page.locator(".review .approve").click();
    await expect.poll(() => version.approved_by).toBe(human);
    await page.goto(roomPath + "/connect");
    await expect(page.locator("#connect .picker button")).toHaveCount(6);
    await capture("connect");
    await page.getByRole("button", { name: "Claude", exact: true }).click();
    await expect(page.locator(".methods code")).toContainText("/mcp");
    await expect(page.locator(".methods code")).toHaveAttribute("translate", "no");
    await capture("connector");
    await page.locator(".methods .back").click();
    await page.getByRole("button", { name: "Telegram", exact: true }).click();
    await page.locator(".methods input").fill("invalid/name");
    await expect(page.locator(".methods svg")).toHaveCount(0);
    await page.locator(".methods input").fill("@placeholder_room_bot");
    await expect(page.locator(".methods a:has(svg)")).toHaveAttribute(
      "href",
      "https://t.me/placeholder_room_bot",
    );
    await capture("telegram");
    await page.goto(roomPath + "/classic");
    await expect(page.locator(".notranslate.v8-console")).toHaveAttribute("translate", "no");
    expect(errors).toEqual([]);
  });
