import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AccessGate } from "./App";
import { adminApi, overviewData, rowList, ApiError } from "./api";
import { parseRoute } from "./model";
import {
  normalizeRateLimits,
  normalizeTelemetry,
  normalizeW7Funnel,
  normalizeW7OrgSnapshot,
  Organization,
  Overview,
  RateLimitsPanel,
  Records,
  TelemetryPanel,
  W1PlatformOps,
  W7CommercialOpsPanel,
} from "./views";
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
    expect(parseRoute("/commercial")).toEqual({ section: "commercial" });
    expect(parseRoute("/orgs/a%2Fb")).toBeNull();
    expect(parseRoute("/weird")).toBeNull();
    expect(parseRoute("/orgs/%EA")).toBeNull();
  });
});

class TestNode extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = {};
  children: TestNode[] = [];
  textContent = "";
  get nodeName() {
    return this.tagName.toUpperCase();
  }
  get options() {
    return this.children;
  }
  get value() {
    return this.attributes.value ?? "";
  }
  set value(value: string) {
    this.setAttribute("value", value);
  }
  selected = false;
  constructor(readonly tagName: string) {
    super();
  }
  setAttribute(k: string, v: string) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k: string) {
    delete this.attributes[k];
  }
  appendChild(child: TestNode) {
    this.children.push(child);
  }
  removeChild(child: TestNode) {
    this.children.splice(this.children.indexOf(child), 1);
  }
  insertBefore(child: TestNode, next: TestNode) {
    this.children.splice(this.children.indexOf(next), 0, child);
  }
  text(): string {
    return this.textContent + this.children.map((c) => c.text()).join("");
  }
}

describe("W1 observability and rate limits panels", () => {
  it("renders disabled status cleanly when W1 flags are off", () => {
    const telHtml = renderToStaticMarkup(<TelemetryPanel state={{ kind: "disabled" }} />);
    const rlHtml = renderToStaticMarkup(<RateLimitsPanel state={{ kind: "disabled" }} />);
    expect(telHtml).toContain("Not enabled on this workspace");
    expect(rlHtml).toContain("Not enabled on this workspace");
  });

  it("normalizes and renders telemetry metrics, webhooks, policies, and 429 events", () => {
    const tel = normalizeTelemetry({
      metrics: [
        {
          route_group: "rooms",
          request_count: 140,
          error_5xx_count: 2,
          do_busy_count: 1,
          queue_depth: 0,
          max_latency_ms: 85,
        },
      ],
      webhooks: [
        {
          id: "wh_1",
          name: "Ops Hook",
          min_5xx_per_min: 5,
          min_p95_ms: 1000,
          enabled: 1,
          last_fired_at: "",
        },
      ],
    });
    const rl = normalizeRateLimits({
      policies: [
        {
          id: "pol_1",
          scope_type: "org",
          scope_id: "org_1",
          rpm_limit: 240,
          burst_limit: 60,
        },
      ],
      events: [
        {
          window_key: "2026-12-15T16:00",
          scope_type: "ip",
          scope_id: "placeholder-ip-hash",
          hits: 55,
          blocked_hits: 5,
        },
      ],
    });
    const telHtml = renderToStaticMarkup(
      <TelemetryPanel state={{ kind: "ready", data: tel }} onAddWebhook={() => {}} />,
    );
    const rlHtml = renderToStaticMarkup(
      <RateLimitsPanel state={{ kind: "ready", data: rl }} onSavePolicy={() => {}} />,
    );
    expect(telHtml).toContain("rooms");
    expect(telHtml).toContain("140 req");
    expect(telHtml).toContain("Ops Hook");
    expect(rlHtml).toContain("org_1");
    expect(rlHtml).toContain("240");
    expect(rlHtml).toContain("placeholder-ip-hash");
    expect(normalizeTelemetry({ items: [] }).metrics).toEqual([]);
    expect(normalizeRateLimits({ items: [] }).policies).toEqual([]);
  });

  it("degrades gracefully on 404 and loads live W1 panels when enabled", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { setTimeout, HTMLIFrameElement: class {} }),
    );
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), {
        documentElement: {},
        createElement: (tag: string) => new TestNode(tag),
        createElementNS: (_ns: string, tag: string) => new TestNode(tag),
        createTextNode: (text: string) =>
          Object.assign(new TestNode("#text"), { nodeType: 3, textContent: text }),
      }),
    );
    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      const client404 = {
        get: vi.fn(async () => {
          throw new ApiError(404);
        }),
        change: vi.fn(async () => {}),
      };
      await act(async () => {
        root.render(<W1PlatformOps client={client404} />);
      });
      expect(container.text()).toContain("Not enabled on this workspace");

      const client200 = {
        get: vi.fn(async (route: string) =>
          route === "w1/telemetry"
            ? {
                total_requests: 500,
                errors_5xx: 0,
                do_busy: 0,
                max_latency_ms: 42,
                buckets: [
                  {
                    route_group: "mcp",
                    request_count: 500,
                    error_5xx_count: 0,
                    do_busy_count: 0,
                    queue_depth: 1,
                    max_latency_ms: 42,
                  },
                ],
              }
            : route === "w1/alert-webhooks"
              ? {
                  webhooks: [
                    {
                      id: "whk_1",
                      name: "Ops Primary",
                      min_5xx_per_min: 5,
                      min_p95_ms: 1000,
                      enabled: true,
                      last_fired_at: null,
                    },
                  ],
                }
              : {
                  policies: [
                    {
                      id: "pol_a",
                      scope_type: "token",
                      scope_id: "tok_placeholder",
                      rpm_limit: 90,
                      burst_limit: 15,
                    },
                  ],
                  events: [],
                },
        ),
        change: vi.fn(async () => {}),
      };
      await act(async () => {
        root.render(<W1PlatformOps client={client200} />);
      });
      expect(container.text()).toContain("mcp");
      expect(container.text()).toContain("500 req");
      expect(container.text()).toContain("Ops Primary");
      expect(container.text()).toContain("tok_placeholder");
      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("W7 commercial ops panel", () => {
  it("normalizes org lookup snapshots and funnel analytics cleanly", () => {
    const org = normalizeW7OrgSnapshot({
      org: { id: "org_placeholder_w7", name: "Placeholder" },
      subscription: { plan_code: "team", status: "active", seat_quantity: 4 },
      usage_meters: [{ agent_messages: 120, tasks_completed: 14, runner_minutes: 45 }],
      invoices: [{ dodo_invoice_id: "inv_1", amount_cents: 8000, status: "paid" }],
      abuse_lock: { locked: true, reason: "Velocity hold" },
      refund_notes: [
        {
          id: "rn_1",
          invoice_id: "inv_1",
          dodo_reference: "dodo_ref_1",
          amount_cents: 8000,
          reason: "14d refund",
        },
      ],
    });
    expect(org.org_id).toBe("org_placeholder_w7");
    expect(org.plan_code).toBe("team");
    expect(org.seat_quantity).toBe(4);
    expect(org.abuse_locked).toBe(true);
    expect(org.meters.length).toBe(3);
    expect(org.invoices[0]?.id).toBe("inv_1");
    expect(org.refund_notes[0]?.dodo_reference).toBe("dodo_ref_1");

    const funnel = normalizeW7Funnel({
      stages: [
        { stage: "signup", events: 25, unique_orgs: 10 },
        { stage: "paid_converted", events: 4, unique_orgs: 4 },
      ],
    });
    expect(funnel).toEqual([
      { stage: "signup", count: 25 },
      { stage: "paid_converted", count: 4 },
    ]);
  });

  it("loads funnel analytics cleanly and degrades on 404 without leaking errors", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { setTimeout, HTMLIFrameElement: class {} }),
    );
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), {
        documentElement: {},
        createElement: (tag: string) => new TestNode(tag),
        createElementNS: (_ns: string, tag: string) => new TestNode(tag),
        createTextNode: (text: string) =>
          Object.assign(new TestNode("#text"), { nodeType: 3, textContent: text }),
      }),
    );
    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      const client404 = {
        get: vi.fn(async () => {
          throw new ApiError(404);
        }),
        change: vi.fn(async () => {}),
      };
      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client404} />);
      });
      expect(container.text()).toContain("Not enabled on this workspace");
      expect(container.text()).toContain("Real funds execute in Dodo");

      const client200 = {
        get: vi.fn(async () => ({
          stages: [
            { stage: "signup", count: 12 },
            { stage: "trial_started", count: 5 },
          ],
        })),
        change: vi.fn(async () => {}),
      };
      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client200} />);
      });
      expect(container.text()).toContain("Signup");
      expect(container.text()).toContain("12");
      expect(container.text()).toContain("Trial started");
      expect(renderToStaticMarkup(<W7CommercialOpsPanel client={client200} />)).toContain(
        'aria-label="Refund Organization ID"',
      );
      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
