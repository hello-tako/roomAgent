import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AccessGate } from "./App";
import { adminApi, overviewData, rowList, ApiError } from "./api";
import { parseRoute } from "./model";
import { Organization, Overview, Records } from "./views";
const actions = { navigate: () => {}, mutate: () => {}, exportCsv: () => {} };
describe("authorization and transport", () => {
  it.each([401, 403])("rejects %i", async (status) => {
    await expect(
      adminApi(async () => new Response(null, { status })).authorize(),
    ).rejects.toMatchObject({ status, denied: true });
  });
  it("never trusts successful status alone", async () => {
    await expect(
      adminApi(async () => Response.json({ permission: "org.admin" })).authorize(),
    ).rejects.toThrow(ApiError);
  });
  it("sends credentialed, uncached requests with non-following redirects", async () => {
    const request = vi.fn(async () => Response.json({ permission: "platform.admin" }));
    await adminApi(request).authorize();
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/\/admin\/me$/),
      expect.objectContaining({ credentials: "include", cache: "no-store", redirect: "error" }),
    );
  });
  it("reuses the provided idempotency key on retries", async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    const api = adminApi(request);
    for (let i = 0; i < 2; i++) await api.change("orgs/example/lock", {}, "test-action");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/admin\/orgs\/example\/lock$/),
      expect.objectContaining({
        method: "POST",
        body: "{}",
        headers: expect.objectContaining({ "x-idempotency-key": "test-action" }),
      }),
    );
  });
  it("does not render navigation or records for unauthenticated sessions", () => {
    for (const gate of ["checking", "denied", "unavailable"] as const) {
      const html = renderToStaticMarkup(<AccessGate gate={gate} retry={() => {}} />);
      expect(html).not.toMatch(/Task states|Fleet overview|<nav|Refresh records/);
      if (gate === "denied") expect(html).toContain("403");
    }
  });
});
describe("admin views", () => {
  it("refuses missing or malformed readings instead of inventing zeroes", () => {
    expect(() => overviewData({})).toThrow();
    expect(() => rowList({ items: [null] })).toThrow();
  });
  it("displays task counts and real zeroes", () => {
    const html = renderToStaticMarkup(
      <Overview
        navigate={() => {}}
        data={overviewData({
          orgs: 0,
          rooms: 2,
          online_agents: 0,
          errors_24h: 0,
          tasks_by_state: { QUEUED: 2, DONE: 3 },
        })}
      />,
    );
    expect(html).toContain("5 total");
    expect(html).toContain("Task states");
    expect(html).toContain("Queued");
  });
  it("does not expose unlisted data or raw contact addresses", () => {
    const html = renderToStaticMarkup(
      <Records
        kind="waitlist"
        actions={actions}
        rows={[
          {
            id: "request-one",
            company: "Fixture Co",
            status: "pending",
            email: "not-for-display@example.invalid",
            note: "not-for-display-text",
          },
        ]}
      />,
    );
    expect(html).not.toMatch(/not-for-display/);
    expect(html).toContain("Approve");
    expect(html).toContain("Export CSV");
  });
  it("has a neutral empty state, and unknown permissions cannot be toggled", () => {
    expect(renderToStaticMarkup(<Records kind="leases" actions={actions} rows={[]} />)).toContain(
      "No expiring leases",
    );
    const html = renderToStaticMarkup(
      <Organization actions={actions} row={{ id: "example", name: "Example", locked: "no" }} />,
    );
    expect(html).toContain("disabled");
    expect(html).toContain("Unknown");
  });
  it("selects known routes only; nested details use a single safe segment", () => {
    expect(parseRoute("/orgs/example")).toEqual({ section: "orgs", org: "example" });
    expect(parseRoute("/orgs/a%2Fb")).toBeNull();
    expect(parseRoute("/weird")).toBeNull();
    expect(parseRoute("/orgs/%EA")).toBeNull();
  });
});
