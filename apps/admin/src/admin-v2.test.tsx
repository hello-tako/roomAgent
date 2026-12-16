import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

import { ApiError } from "./api";
import {
  ControlPlaneV2,
  formatRemainingTtl,
  normalizeBreakGlassList,
  normalizeDlqEntries,
  normalizeMerkleVerify,
  normalizeNoisyNeighbors,
  normalizeStatusOutbox,
} from "./ControlPlaneV2";
import { parseRoute, sections } from "./model";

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
  set value(v: string) {
    this.setAttribute("value", v);
  }
  get type() {
    return this.attributes.type ?? (this.nodeName === "INPUT" ? "text" : "");
  }
  set type(v: string) {
    this.setAttribute("type", v);
  }
  get checked() {
    return this.attributes.checked === "true";
  }
  set checked(v: boolean) {
    if (v) this.setAttribute("checked", "true");
    else this.removeAttribute("checked");
  }
  get disabled() {
    return "disabled" in this.attributes;
  }
  set disabled(v: boolean) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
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

function installTestDom() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      setTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      HTMLIFrameElement: class {},
    }),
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
}

describe("Platform Admin Control Plane v2 (V9-UI-6)", () => {
  it("registers /control-plane route and normalizes all 5 Control Plane v2 payloads", () => {
    expect(parseRoute("/control-plane")).toEqual({ section: "control-plane" });
    expect(sections.some((s) => s.id === "control-plane")).toBe(true);

    const status = normalizeStatusOutbox({
      overall: "operational",
      components: [{ slug: "api", name: "API Gateway", status: "operational" }],
      incidents: [
        { id: "inc_1", title: "Edge latency spike", severity: "minor", status: "resolved" },
      ],
      outbox: [
        {
          id: "m_1",
          recipient_hash: "sha256:aa11",
          template: "hitl_alert",
          status: "sent",
          attempts: 1,
        },
      ],
    });
    expect(status.components).toHaveLength(1);
    expect(status.outbox[0]?.recipient_hash).toBe("sha256:aa11");

    const dlq = normalizeDlqEntries({
      items: [
        {
          id: "dlq_01",
          queue: "webhooks",
          error_code: "TIMEOUT_504",
          attempts: 4,
          payload_digest: "sha256:deadbeef",
        },
      ],
    });
    expect(dlq[0]?.id).toBe("dlq_01");

    const noisy = normalizeNoisyNeighbors({
      tenants: [
        {
          org_id: "org_noisy_1",
          rpm: 2400,
          do_busy_count: 19,
          error_rate_pct: 4.2,
          queue_share_pct: 38,
        },
      ],
    });
    expect(noisy[0]?.org_id).toBe("org_noisy_1");

    const merkle = normalizeMerkleVerify(
      {
        org_id: "org_a",
        verified: true,
        hash_chain_valid: true,
        merkle_root: "sha256:99aa",
        tree_size: 512,
        consistency_proof_nodes: 9,
      },
      "org_a",
    );
    expect(merkle.verified).toBe(true);
    expect(merkle.tree_size).toBe(512);

    const bg = normalizeBreakGlassList({
      requests: [
        {
          id: "bg_1",
          target_org_id: "org_a",
          scope: "audit.merkle_inspect",
          justification: "SEV-1",
          requester_hash: "adm_1",
          status: "pending_countersign",
          expires_at: "2026-12-16T05:15:00Z",
        },
      ],
    });
    expect(bg[0]?.status).toBe("pending_countersign");
    expect(formatRemainingTtl("2026-12-16T05:15:00Z", Date.parse("2026-12-16T05:00:00Z"))).toBe(
      "15:00",
    );
    expect(formatRemainingTtl("", Date.parse("2026-12-16T05:00:00Z"))).toBe("--:--");
    expect(formatRemainingTtl("not-a-date", Date.parse("2026-12-16T05:00:00Z"))).toBe("--:--");
  });

  it("degrades gracefully on 404 when V9_DPOP_MERKLE_ADMIN2_ENABLED is off and revokes on 403", async () => {
    installTestDom();
    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);

      const client404 = {
        get: vi.fn(async () => {
          throw new ApiError(404, "FEATURE_DISABLED", "Disabled");
        }),
        change: vi.fn(async () => undefined),
      };
      await act(async () => {
        root.render(<ControlPlaneV2 client={client404} />);
      });
      expect(container.text()).toContain("V9_DPOP_MERKLE_ADMIN2_ENABLED=0");
      expect(container.text()).toContain("Not enabled on this workspace");

      const revoke = vi.fn();
      const client403 = {
        get: vi.fn(async () => {
          throw new ApiError(403);
        }),
        change: vi.fn(async () => undefined),
      };
      await act(async () => {
        root.render(<ControlPlaneV2 client={client403} revoke={revoke} />);
      });
      expect(revoke).toHaveBeenCalled();

      const client500 = {
        get: vi.fn(async () => {
          throw new ApiError(500, "INTERNAL", "Control plane datastore offline");
        }),
        change: vi.fn(async () => undefined),
      };
      await act(async () => {
        root.render(<ControlPlaneV2 client={client500} />);
      });
      expect(container.text()).toContain("Status & outbox telemetry is temporarily unavailable.");
      expect(container.text()).toContain("DLQ inspector is temporarily unavailable.");
      expect(container.text()).toContain("Noisy-neighbor leaderboard is temporarily unavailable.");
      expect(container.text()).toContain(
        "Break-Glass governance service is temporarily unavailable.",
      );

      await act(async () => root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("operates all 5 Control Plane v2 panels: outbox, DLQ replay, surgical throttle, Merkle verify, and Dual-Control Break-Glass", async () => {
    installTestDom();
    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      const now = Date.now();
      const expiresSoon = new Date(now + 14 * 60_000).toISOString();

      const client = {
        get: vi.fn(async (route: string) => {
          if (route === "v2/status-outbox") {
            return {
              overall: "operational",
              components: [{ slug: "gateway", name: "Edge API Gateway", status: "operational" }],
              incidents: [],
              outbox: [
                {
                  id: "em_1",
                  recipient_hash: "sha256:outbox01",
                  template: "stepup_notice",
                  status: "sent",
                  attempts: 1,
                },
              ],
            };
          }
          if (route === "v2/dlq") {
            return {
              items: [
                {
                  id: "dlq_91",
                  queue: "github_hooks",
                  error_code: "UPSTREAM_503",
                  attempts: 3,
                  payload_digest: "sha256:dlqdigest",
                },
              ],
            };
          }
          if (route === "v2/noisy-neighbors") {
            return {
              tenants: [
                {
                  org_id: "org_hot_77",
                  rpm: 3200,
                  do_busy_count: 14,
                  error_rate_pct: 5.1,
                  queue_share_pct: 44,
                  throttled: false,
                },
              ],
            };
          }
          if (route === "v2/orgs/org_hot_77/merkle-verify") {
            return {
              org_id: "org_hot_77",
              verified: true,
              hash_chain_valid: true,
              merkle_root: "sha256:rfc9162root0077",
              tree_size: 1024,
              consistency_proof_nodes: 10,
              verified_at: "2026-12-16T05:00:00Z",
            };
          }
          if (route === "v2/break-glass") {
            return {
              requests: [
                {
                  id: "bg_42",
                  target_org_id: "org_hot_77",
                  scope: "audit.merkle_inspect",
                  justification: "SEV-1 customer-approved audit check",
                  requester_hash: "adm_hash_alpha",
                  countersigner_hash: null,
                  status: "pending_countersign",
                  expires_at: expiresSoon,
                  customer_audit_receipt_id: null,
                },
              ],
            };
          }
          return {};
        }),
        change: vi.fn(async () => ({ ok: true })),
      };

      await act(async () => {
        root.render(<ControlPlaneV2 client={client} />);
      });

      const txt = container.text();
      expect(txt).toContain("Edge API Gateway");
      expect(txt).toContain("sha256:outbox01");
      expect(txt).toContain("dlq_91");
      expect(txt).toContain("org_hot_77");
      expect(txt).toContain("two independent Platform Admins");
      expect(txt).toContain("15-minute TTL");
      expect(txt).toContain("transparent audit receipt directly into the customer");

      // 1. Trigger DLQ bulk replay
      const replayBtn = container
        .all()
        .find((n) => n.attributes["data-testid"] === "dlq-bulk-replay-btn");
      expect(replayBtn).toBeDefined();
      const clickReplay = new Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(clickReplay, "target", { value: replayBtn });
      await act(async () => {
        container.dispatchEvent(clickReplay);
      });
      expect(client.change).toHaveBeenCalledWith(
        "v2/dlq/replay-batch",
        expect.objectContaining({ item_ids: ["dlq_91"] }),
        expect.any(String),
      );

      // 2. Trigger 1-Click Surgical Throttle
      const throttleBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text().includes("1-Click Surgical Throttle"));
      expect(throttleBtn).toBeDefined();
      const clickThrottle = new Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(clickThrottle, "target", { value: throttleBtn });
      await act(async () => {
        container.dispatchEvent(clickThrottle);
      });
      expect(client.change).toHaveBeenCalledWith(
        "v2/tenants/org_hot_77/throttle",
        expect.objectContaining({ reason: "noisy_neighbor_surgical_throttle" }),
        expect.any(String),
      );

      // 3. Trigger RFC 9162 Merkle Verification
      const merkleInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Merkle verify Organization ID");
      expect(merkleInput).toBeDefined();
      merkleInput!.setAttribute("value", "org_hot_77");
      const inputEv = new Event("input", { bubbles: true });
      Object.defineProperty(inputEv, "target", { value: merkleInput });
      await act(async () => {
        container.dispatchEvent(inputEv);
      });
      const merkleForm = container
        .all()
        .find((n) => n.nodeName === "FORM" && n.all().includes(merkleInput!));
      const submitEv = new Event("submit", { bubbles: true, cancelable: true });
      Object.defineProperty(submitEv, "target", { value: merkleForm });
      await act(async () => {
        container.dispatchEvent(submitEv);
      });
      expect(container.text()).toContain("VERIFIED");
      expect(container.text()).toContain("sha256:rfc9162root0077");

      // 4. Countersign Dual-Control Break-Glass
      const signBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text().includes("Countersign (2nd Admin)"));
      expect(signBtn).toBeDefined();
      const clickSign = new Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(clickSign, "target", { value: signBtn });
      await act(async () => {
        container.dispatchEvent(clickSign);
      });
      expect(client.change).toHaveBeenCalledWith(
        "v2/break-glass/bg_42/countersign",
        {},
        expect.any(String),
      );

      await act(async () => root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
