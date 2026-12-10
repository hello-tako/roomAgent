import { describe, expect, it } from "vitest";
import type { LeaseItem } from "../api";
import { buildLeaseTree, formatLeaseRemaining } from "./lease-tree";

describe("file lease directory tree", () => {
  it("builds nested repo tree from listLeases and filters out released leases", () => {
    const leases: LeaseItem[] = [
      {
        lease_id: "lse_1",
        room_id: "rm_1",
        task_id: "tsk_39",
        employee_id: "emp_claude",
        employee_name: "Claude-1",
        repo: "hello-tako/roomAgent",
        paths: ["apps/api/src/routes.ts", "apps/api/**"],
        status: "active",
        acquired_at: "2026-12-10T10:00:00.000Z",
        expires_at: "2026-12-10T10:15:00.000Z",
      },
      {
        lease_id: "lse_2",
        room_id: "rm_1",
        task_id: "tsk_40",
        employee_id: "emp_codex",
        employee_name: "Codex-2",
        repo: "hello-tako/roomAgent",
        paths: ["packages/bridge"],
        status: "active",
        acquired_at: "2026-12-10T10:01:00.000Z",
        expires_at: "2026-12-10T10:20:00.000Z",
      },
      {
        lease_id: "lse_released",
        room_id: "rm_1",
        task_id: "tsk_99",
        employee_id: "emp_old",
        employee_name: "Old",
        repo: "hello-tako/roomAgent",
        paths: ["docs/**"],
        status: "released",
        acquired_at: "2026-12-10T09:00:00.000Z",
        expires_at: "2026-12-10T09:10:00.000Z",
      },
    ];

    const tree = buildLeaseTree(leases);
    expect(tree).toHaveLength(1);
    const repo = tree[0]!;
    expect(repo.name).toBe("hello-tako/roomAgent");
    expect(repo.children.map((c) => c.name)).toEqual(["apps", "packages"]);

    const appsNode = repo.children[0]!;
    const apiNode = appsNode.children[0]!;
    expect(apiNode.name).toBe("api");
    expect(apiNode.holder?.employeeName).toBe("Claude-1");
    expect(apiNode.holder?.taskId).toBe("tsk_39");

    const packagesNode = repo.children[1]!;
    const bridgeNode = packagesNode.children[0]!;
    expect(bridgeNode.name).toBe("bridge");
    expect(bridgeNode.holder?.employeeName).toBe("Codex-2");
  });

  it("formats remaining lease countdown accurately", () => {
    const now = Date.parse("2026-12-10T10:00:00.000Z");
    expect(formatLeaseRemaining("2026-12-10T10:12:00.000Z", now)).toEqual({
      label: "12m left",
      expired: false,
      urgent: false,
    });
    expect(formatLeaseRemaining("2026-12-10T10:00:45.000Z", now)).toEqual({
      label: "45s left",
      expired: false,
      urgent: true,
    });
    expect(formatLeaseRemaining("2026-12-10T09:59:00.000Z", now)).toEqual({
      label: "expired",
      expired: true,
      urgent: true,
    });
  });
});
