import { expect, test, type Page } from "@playwright/test";
import { brandUrls } from "../../../packages/domain/src/brand";
const local = brandUrls("local");
const cors = {
  "access-control-allow-origin": local.ADMIN_URL,
  "access-control-allow-credentials": "true",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,x-idempotency-key",
};
const overview = {
  orgs: 2,
  rooms: 8,
  online_agents: 3,
  errors_24h: 1,
  tasks_by_state: { QUEUED: 4, DONE: 8 },
};
type Result = { body?: unknown; status?: number };
async function fixture(
  page: Page,
  handler: (route: string, method: string, key: string | undefined, body: string | null) => Result,
) {
  await page.route(local.API_URL + "/admin/**", async (route) => {
    const req = route.request(),
      u = new URL(req.url());
    if (req.method() === "OPTIONS") return await route.fulfill({ status: 204, headers: cors });
    const r = handler(
      u.pathname.slice("/admin/".length) + u.search,
      req.method(),
      req.headers()["x-idempotency-key"],
      req.postData(),
    );
    return await route.fulfill({ status: r.status ?? 200, headers: cors, json: r.body ?? {} });
  });
}
test("nonadmin on deep link never sees or requests any records", async ({ page }) => {
  const calls: string[] = [];
  await fixture(page, (path) => {
    calls.push(path);
    return { status: 403 };
  });
  await page.goto("/orgs/fixture");
  await expect(page.getByRole("heading", { name: "Access denied" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  expect(calls).toEqual(["me"]);
});
test("an unexpected access response clears the workspace from a destination", async ({ page }) => {
  await fixture(page, (path) =>
    path === "me"
      ? { body: { permission: "platform.admin" } }
      : path === "overview"
        ? { body: overview }
        : { status: 403 },
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Task states" })).toBeVisible();
  await page.getByRole("link", { name: "Organizations", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Access denied" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
});
test("keyboard-confirmed mutation retries an ambiguous result using one key", async ({ page }) => {
  const keys: (string | undefined)[] = [];
  await fixture(page, (path, method, key, body) => {
    if (path === "me") return { body: { permission: "platform.admin" } };
    if (path === "orgs/fixture/lock" && method === "POST") {
      keys.push(key);
      expect(body).toBe("{}");
      return { status: keys.length === 1 ? 503 : 200 };
    }
    if (path === "orgs/fixture")
      return {
        body: {
          id: "fixture",
          name: "Fixture team",
          locked: keys.length > 1,
          flags: { signup: false, memory: false, dag: true },
        },
      };
    return { status: 404 };
  });
  await page.goto("/orgs/fixture");
  await page.getByRole("button", { name: "Lock organization" }).click();
  const d = page.getByRole("dialog");
  await expect(d.getByRole("button", { name: "Cancel" })).toBeFocused();
  await d.getByRole("button", { name: "Lock organization" }).press("Enter");
  await expect(d.getByRole("alert")).toBeVisible();
  await d.getByRole("button", { name: "Lock organization" }).press("Enter");
  await expect(d).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Unlock organization" })).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});
test("375px viewport supports keyboard navigation and light/dark without overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await fixture(page, (path) =>
    path === "me"
      ? { body: { permission: "platform.admin" } }
      : path === "overview"
        ? { body: overview }
        : { body: { items: [] } },
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Task states" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Switch to light theme" }).press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.getByRole("button", { name: "Toggle navigation" }).press("Enter");
  await expect(page.getByRole("button", { name: "Close navigation" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Toggle navigation" })).toBeFocused();
  await page.keyboard.press("Enter");
  await page.getByRole("link", { name: "Task exceptions", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Task exceptions", exact: true })).toBeVisible();
  await expect(page.getByText("No task exceptions found.")).toBeVisible();
});

test("feature flags use explicit organization-scoped booleans and audit filters reload", async ({
  page,
}) => {
  let enabled = false,
    auditQuery = "";
  await fixture(page, (path, method, key, body) => {
    if (path === "me") return { body: { permission: "platform.admin" } };
    if (path === "flags")
      return {
        body: { items: [{ org_id: "example", signup: false, memory: enabled, dag: false }] },
      };
    if (path === "orgs/example/flags" && method === "POST") {
      expect(key).toBeTruthy();
      expect(JSON.parse(body ?? "null")).toEqual({ memory: true });
      enabled = true;
      return { status: 200 };
    }
    if (path.startsWith("audit")) {
      auditQuery = path;
      return { body: { items: [] } };
    }
    return { status: 404 };
  });
  await page.goto("/flags");
  await page.getByRole("button", { name: "Memory for example: off, change" }).click();
  await page.getByRole("button", { name: "Enable Memory", exact: true }).click();
  await expect(page.getByRole("button", { name: "Memory for example: on, change" })).toBeVisible();
  await page.getByRole("link", { name: "Audit log", exact: true }).click();
  await page.getByLabel("Organization ID").fill("example");
  await page.getByLabel("Action", { exact: true }).fill("flags changed");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect.poll(() => auditQuery).toBe("audit?org_id=example&action=flags+changed");
});
