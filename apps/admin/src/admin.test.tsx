import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.stubEnv("VITE_W7_ADMIN_OPS_ENABLED", "1");
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});
import { renderToStaticMarkup } from "react-dom/server";
import { AccessGate } from "./App";
import { adminApi, overviewData, rowList, ApiError } from "./api";
import { isW7AdminOpsEnabled, parseRoute } from "./model";
import {
  normalizeRateLimits,
  normalizeTelemetry,
  normalizeW7Funnel,
  normalizeW7FunnelDetailed,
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
  it("returns parsed JSON from change() and sends DELETE via remove()", async () => {
    const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({ signing_secret: "placeholder_whsec_api" }),
    );
    const client = adminApi(request);
    const created = await client.change(
      "w1/alert-webhooks",
      { name: "Ops" },
      "placeholder-idem-post",
    );
    expect(created).toEqual({ signing_secret: "placeholder_whsec_api" });

    const deleted = await client.remove("w1/alert-webhooks/wh_1", "placeholder-idem-del");
    expect(deleted).toBeUndefined();
    expect(request).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/admin\/w1\/alert-webhooks\/wh_1$/),
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "x-idempotency-key": "placeholder-idem-del" }),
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
  parentNode: TestNode | null = null;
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
  get type() {
    return this.attributes.type ?? (this.nodeName === "INPUT" ? "text" : "");
  }
  set type(value: string) {
    this.setAttribute("type", value);
  }
  get disabled() {
    return "disabled" in this.attributes;
  }
  set disabled(v: boolean) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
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
    child.parentNode = this;
    this.children.push(child);
  }
  removeChild(child: TestNode) {
    child.parentNode = null;
    this.children.splice(this.children.indexOf(child), 1);
  }
  insertBefore(child: TestNode, next: TestNode) {
    child.parentNode = this;
    this.children.splice(this.children.indexOf(next), 0, child);
  }
  all(): TestNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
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

  it("aggregates 1-minute buckets by route_group and reads top-level p95_latency_ms", () => {
    const snap = normalizeTelemetry({
      p95_latency_ms: 118,
      buckets: [
        {
          bucket_minute: "2026-12-15T16:00",
          route_group: "rooms",
          request_count: 40,
          error_5xx_count: 1,
          do_busy_count: 2,
          queue_depth: 3,
          max_latency_ms: 85,
        },
        {
          bucket_minute: "2026-12-15T16:01",
          route_group: "rooms",
          request_count: 60,
          error_5xx_count: 2,
          do_busy_count: 1,
          queue_depth: 7,
          max_latency_ms: 140,
        },
        {
          bucket_minute: "2026-12-15T16:01",
          route_group: "mcp",
          request_count: 25,
          error_5xx_count: 0,
          do_busy_count: 0,
          queue_depth: 1,
          max_latency_ms: 50,
        },
      ],
    });
    expect(snap.p95_latency_ms).toBe(118);
    expect(snap.total_requests).toBe(125);
    expect(snap.error_5xx_count).toBe(3);
    expect(snap.do_busy_count).toBe(3);
    expect(snap.max_latency_ms).toBe(140);
    expect(snap.metrics).toEqual([
      {
        route_group: "rooms",
        request_count: 100,
        error_5xx_count: 3,
        do_busy_count: 3,
        queue_depth: 7,
        max_latency_ms: 140,
        p95_latency_ms: null,
      },
      {
        route_group: "mcp",
        request_count: 25,
        error_5xx_count: 0,
        do_busy_count: 0,
        queue_depth: 1,
        max_latency_ms: 50,
        p95_latency_ms: null,
      },
    ]);
  });

  it("surfaces 401/403 access denial instead of disabled, preserves form inputs on failure, shows signing_secret, and deletes webhooks", async () => {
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

      // 1. 401/403 must NOT render "Not enabled on this workspace" and must invoke revoke()
      const revoke = vi.fn();
      const client403 = {
        get: vi.fn(async () => {
          throw new ApiError(403);
        }),
        change: vi.fn(async () => undefined),
      };
      await act(async () => {
        root.render(<W1PlatformOps client={client403} revoke={revoke} />);
      });
      expect(container.text()).not.toContain("Not enabled on this workspace");
      expect(container.text()).toContain("Access denied (403)");
      expect(revoke).toHaveBeenCalled();

      // 2. Failed POST preserves form inputs; succeeded POST reveals one-time signing_secret; Delete calls remove()
      let failNextChange = true;
      const clientOps = {
        get: vi.fn(async (route: string) =>
          route === "w1/telemetry"
            ? {
                p95_latency_ms: 64,
                buckets: [
                  {
                    route_group: "mcp",
                    request_count: 10,
                    error_5xx_count: 0,
                    do_busy_count: 0,
                    queue_depth: 1,
                    max_latency_ms: 80,
                  },
                ],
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
            : { policies: [], events: [] },
        ),
        change: vi.fn(async () => {
          if (failNextChange) {
            throw new ApiError(500);
          }
          return { id: "whk_2", signing_secret: "placeholder_whsec_live_1" };
        }),
        remove: vi.fn(async () => undefined),
      };

      await act(async () => {
        root.render(<W1PlatformOps client={clientOps} />);
      });
      expect(container.text()).toContain("64 ms max");

      const findInputByPlaceholder = (ph: string) => {
        const node = container
          .all()
          .find((n) => n.nodeName === "INPUT" && n.attributes.placeholder === ph);
        if (!node) throw new Error(`Missing input placeholder=${ph}`);
        return node;
      };
      const setInputValue = async (input: TestNode, value: string) => {
        input.setAttribute("value", value);
        const ev = new Event("input", { bubbles: true });
        Object.defineProperty(ev, "target", { value: input });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };
      const submitForm = async (formIndex: number) => {
        const forms = container.all().filter((n) => n.nodeName === "FORM");
        const form = forms[formIndex];
        if (!form) throw new Error(`Missing form[${formIndex}]`);
        const ev = new Event("submit", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "target", { value: form });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };

      const whNameInput = findInputByPlaceholder("Primary ops alert");
      const whUrlInput = findInputByPlaceholder("https://alerts.example/hook");
      const scopeInput = findInputByPlaceholder("org_... or token/ip");

      await setInputValue(whNameInput, "Pager Hook");
      await setInputValue(whUrlInput, "https://alerts.kumiro.example/hook");
      await setInputValue(scopeInput, "placeholder_org_1");

      // Submit both while server fails with 500 -> inputs MUST remain populated
      await submitForm(0);
      await submitForm(1);
      expect(container.text()).toContain("Could not save alert webhook.");
      expect(container.text()).toContain("Could not update rate limit policy.");
      expect(whNameInput.value).toBe("Pager Hook");
      expect(whUrlInput.value).toBe("https://alerts.kumiro.example/hook");
      expect(scopeInput.value).toBe("placeholder_org_1");

      // Retry when server succeeds -> displays signing_secret and clears inputs
      failNextChange = false;
      await submitForm(0);
      expect(container.text()).toContain("placeholder_whsec_live_1");
      expect(whNameInput.value).toBe("");
      expect(whUrlInput.value).toBe("");

      await submitForm(1);
      expect(scopeInput.value).toBe("");

      // Click Delete on existing webhook
      const deleteBtn = container
        .all()
        .find(
          (n) =>
            n.nodeName === "BUTTON" && n.attributes["aria-label"] === "Delete webhook Ops Primary",
        );
      expect(deleteBtn).toBeDefined();
      const clickEv = new Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(clickEv, "target", { value: deleteBtn });
      await act(async () => {
        container.dispatchEvent(clickEv);
      });
      expect(clientOps.remove).toHaveBeenCalledWith("w1/alert-webhooks/whk_1", expect.any(String));

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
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

  it("gates the commercial section on VITE_W7_ADMIN_OPS_ENABLED", async () => {
    expect(isW7AdminOpsEnabled(undefined)).toBe(false);
    expect(isW7AdminOpsEnabled("")).toBe(false);
    expect(isW7AdminOpsEnabled("0")).toBe(false);
    expect(isW7AdminOpsEnabled("false")).toBe(false);
    expect(isW7AdminOpsEnabled("1")).toBe(true);
    expect(isW7AdminOpsEnabled("true")).toBe(true);
    expect(isW7AdminOpsEnabled(" TRUE ")).toBe(true);

    try {
      vi.stubEnv("VITE_W7_ADMIN_OPS_ENABLED", "0");
      expect(parseRoute("/commercial")).toBeNull();

      vi.resetModules();
      const disabledModel = await import("./model");
      expect(disabledModel.sections.some((s) => s.id === "commercial")).toBe(false);
      expect(disabledModel.parseRoute("/commercial")).toBeNull();
    } finally {
      vi.stubEnv("VITE_W7_ADMIN_OPS_ENABLED", "1");
    }
  });

  it("parses JSON error codes in adminApi, reads live_usage/live_aggregates, displays unique_orgs, and enables direct refund notes", async () => {
    const errClient = adminApi(async () =>
      Response.json(
        { error: { code: "NOT_FOUND", message: "Organization was not found." } },
        { status: 404 },
      ),
    );
    await expect(errClient.get("w7/orgs/org_missing")).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      serverMessage: "Organization was not found.",
    });

    const liveOrg = normalizeW7OrgSnapshot({
      org: { id: "org_placeholder_live" },
      subscription: null,
      usage_meters: [],
      live_aggregates: {
        tasks_completed: 7,
        storage_bytes: 4096,
        packs_installed: 2,
        integrations_active: 3,
      },
      invoices: [],
      refund_notes: [],
    });
    expect(liveOrg.meters).toEqual([
      { metric: "tasks_completed", value: 7 },
      { metric: "storage_bytes", value: 4096 },
      { metric: "packs_installed", value: 2 },
      { metric: "integrations_active", value: 3 },
    ]);

    const liveUsageOrg = normalizeW7OrgSnapshot({
      org: { id: "org_placeholder_live_usage" },
      usage_meters: [],
      live_usage: { agent_messages: 33, runner_minutes: 12 },
    });
    expect(liveUsageOrg.meters).toEqual([
      { metric: "agent_messages", value: 33 },
      { metric: "runner_minutes", value: 12 },
    ]);

    expect(
      normalizeW7FunnelDetailed({
        stages: [
          { stage: "signup", events: 25, unique_orgs: 10 },
          { stage: "paid_converted", count: 4 },
        ],
      }),
    ).toEqual([
      { stage: "signup", count: 25, unique_orgs: 10 },
      { stage: "paid_converted", count: 4, unique_orgs: null },
    ]);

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

      const client = {
        get: vi.fn(async (route: string) => {
          if (route === "w7/analytics/funnel") {
            return {
              stages: [
                { stage: "signup", events: 25, unique_orgs: 10 },
                { stage: "activated", events: 9, unique_orgs: 6 },
              ],
            };
          }
          if (route === "commercial/orgs/org_missing") {
            throw new ApiError(404, "NOT_FOUND", "Organization was not found.");
          }
          if (route === "commercial/orgs/org_disabled") {
            throw new ApiError(404, "FEATURE_DISABLED", "Feature is disabled.");
          }
          return {
            org: { id: "org_placeholder_direct" },
            subscription: { plan_code: "pro", status: "active", seat_quantity: 1 },
            usage_meters: [],
            live_usage: { agent_messages: 51, packs_installed: 2 },
            invoices: [],
            refund_notes: [],
          };
        }),
        change: vi.fn(async () => ({ ok: true })),
      };

      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client} />);
      });

      // Funnel renders both unique_orgs and event counts
      expect(container.text()).toContain("Unique orgs");
      expect(container.text()).toContain("Events");
      expect(container.text()).toContain("10");
      expect(container.text()).toContain("25");

      const setInput = async (input: TestNode, value: string) => {
        input.setAttribute("value", value);
        const ev = new Event("input", { bubbles: true });
        Object.defineProperty(ev, "target", { value: input });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };
      const submitForm = async (formIndex: number) => {
        const forms = container.all().filter((n) => n.nodeName === "FORM");
        const form = forms[formIndex];
        if (!form) throw new Error(`Missing form[${formIndex}]`);
        const ev = new Event("submit", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "target", { value: form });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };

      const inputs = container.all().filter((n) => n.nodeName === "INPUT");
      const lookupInput = inputs[0]!;
      const refundOrgInput = container
        .all()
        .find(
          (n) => n.nodeName === "INPUT" && n.attributes["aria-label"] === "Refund Organization ID",
        )!;
      const invoiceInput = container
        .all()
        .find((n) => n.nodeName === "INPUT" && n.attributes.placeholder === "inv_...")!;
      const dodoInput = container
        .all()
        .find((n) => n.nodeName === "INPUT" && n.attributes.placeholder === "dodo_ref_...")!;
      const reasonInput = container
        .all()
        .find(
          (n) => n.nodeName === "INPUT" && n.attributes.placeholder === "14-day support refund",
        )!;
      const refundBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text().includes("Record Refund Note"))!;

      // 1. Direct typing into Refund Organization ID (with lookup input empty) enables Record Refund Note
      expect(lookupInput.value).toBe("");
      expect(refundBtn.disabled).toBe(true);
      await setInput(refundOrgInput, "org_placeholder_direct");
      await setInput(invoiceInput, "inv_placeholder_1");
      await setInput(dodoInput, "dodo_ref_placeholder_1");
      await setInput(reasonInput, "14-day guarantee");
      expect(refundBtn.disabled).toBe(false);

      await submitForm(1);
      expect(client.change).toHaveBeenCalledWith(
        "w7/orgs/org_placeholder_direct/refund-notes",
        expect.objectContaining({
          invoice_id: "inv_placeholder_1",
          dodo_reference: "dodo_ref_placeholder_1",
          amount_cents: 800,
          reason: "14-day guarantee",
        }),
        expect.any(String),
      );
      expect(container.text()).toContain("Agent messages");
      expect(container.text()).toContain("51");

      // 2. Clearing both lookup input and refundOrgId while orgState is ready STILL enables Record Refund Note
      await setInput(lookupInput, "");
      await setInput(refundOrgInput, "");
      await setInput(invoiceInput, "inv_placeholder_2");
      await setInput(dodoInput, "dodo_ref_placeholder_2");
      await setInput(reasonInput, "Follow-up refund note");
      expect(refundBtn.disabled).toBe(false);

      // 3. Lookup 404 NOT_FOUND shows explicit alert instead of "Not enabled on this workspace"
      await setInput(lookupInput, "org_missing");
      await submitForm(0);
      expect(container.text()).toContain("Organization was not found.");
      expect(container.text()).not.toContain("Not enabled on this workspace");

      // 4. Lookup 404 FEATURE_DISABLED shows "Not enabled on this workspace"
      await setInput(lookupInput, "org_disabled");
      await submitForm(0);
      expect(container.text()).toContain("Not enabled on this workspace");

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
