import type { LeaseItem } from "../api";
import { getAgentColor, type AgentColorToken } from "./agent-colors";

export interface LeaseHolderInfo {
  readonly leaseId: string;
  readonly employeeId: string;
  readonly employeeName: string;
  readonly taskId: string;
  readonly repo: string;
  readonly pathPattern: string;
  readonly expiresAt: string;
  readonly color: AgentColorToken;
}

export interface LeaseTreeNode {
  readonly id: string;
  readonly name: string;
  readonly fullPath: string;
  readonly isRepoRoot: boolean;
  readonly holder: LeaseHolderInfo | null;
  readonly children: LeaseTreeNode[];
}

function normalizePatternToSegments(raw: string): string[] {
  const cleaned = raw
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+\*+$/, "")
    .replace(/\/+$/, "");
  if (!cleaned || cleaned === "*" || cleaned === "**") {
    return [];
  }
  return cleaned.split("/").filter((seg) => seg.length > 0 && seg !== "*" && seg !== "**");
}

interface MutableNode {
  id: string;
  name: string;
  fullPath: string;
  isRepoRoot: boolean;
  holder: LeaseHolderInfo | null;
  children: Map<string, MutableNode>;
}

/**
 * Builds a deterministic directory tree from listLeases() results, grouped by repo.
 * Each leased path/directory node carries the holder agent color and expiry metadata.
 */
export function buildLeaseTree(leases: readonly LeaseItem[]): LeaseTreeNode[] {
  const activeLeases = leases.filter((lease) => lease.status.toLowerCase() !== "released");
  const repoRoots = new Map<string, MutableNode>();

  for (const lease of activeLeases) {
    const repoName = lease.repo.trim() || "repository";
    let root = repoRoots.get(repoName);
    if (!root) {
      root = {
        id: `repo:${repoName}`,
        name: repoName,
        fullPath: repoName,
        isRepoRoot: true,
        holder: null,
        children: new Map(),
      };
      repoRoots.set(repoName, root);
    }

    const holder: LeaseHolderInfo = {
      leaseId: lease.lease_id,
      employeeId: lease.employee_id,
      employeeName: lease.employee_name,
      taskId: lease.task_id,
      repo: repoName,
      pathPattern: "",
      expiresAt: lease.expires_at,
      color: getAgentColor(lease.employee_id),
    };

    const paths = lease.paths.length > 0 ? lease.paths : ["*"];
    for (const rawPath of paths) {
      const segments = normalizePatternToSegments(rawPath);
      const pathHolder: LeaseHolderInfo = { ...holder, pathPattern: rawPath };

      if (segments.length === 0) {
        root.holder = pathHolder;
        continue;
      }

      let cursor = root;
      let builtPath = "";
      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i]!;
        builtPath = builtPath ? `${builtPath}/${segment}` : segment;
        let child = cursor.children.get(segment);
        if (!child) {
          child = {
            id: `${repoName}:${builtPath}`,
            name: segment,
            fullPath: builtPath,
            isRepoRoot: false,
            holder: null,
            children: new Map(),
          };
          cursor.children.set(segment, child);
        }
        if (i === segments.length - 1) {
          child.holder = pathHolder;
        }
        cursor = child;
      }
    }
  }

  function freeze(node: MutableNode): LeaseTreeNode {
    const children = Array.from(node.children.values())
      .map(freeze)
      .sort((a, b) => {
        const aIsDir = a.children.length > 0 || !a.name.includes(".");
        const bIsDir = b.children.length > 0 || !b.name.includes(".");
        if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return {
      id: node.id,
      name: node.name,
      fullPath: node.fullPath,
      isRepoRoot: node.isRepoRoot,
      holder: node.holder,
      children,
    };
  }

  return Array.from(repoRoots.values())
    .map(freeze)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function formatLeaseRemaining(
  expiresAt: string,
  nowMs = Date.now(),
): {
  label: string;
  expired: boolean;
  urgent: boolean;
} {
  const expiryMs = Date.parse(expiresAt);
  if (Number.isNaN(expiryMs)) {
    return { label: "unknown", expired: false, urgent: false };
  }
  const diffSec = Math.floor((expiryMs - nowMs) / 1000);
  if (diffSec <= 0) {
    return { label: "expired", expired: true, urgent: true };
  }
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return { label: `${hours}h ${remMins}m left`, expired: false, urgent: false };
  }
  if (mins >= 1) {
    return {
      label: `${String(mins).padStart(2, "0")}m left`,
      expired: false,
      urgent: diffSec <= 120,
    };
  }
  return { label: `${secs}s left`, expired: false, urgent: true };
}
