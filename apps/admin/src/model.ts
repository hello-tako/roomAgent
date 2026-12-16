import {
  Blocks,
  Building2,
  ClipboardList,
  CreditCard,
  Flag,
  GitFork,
  Hourglass,
  Inbox,
  LayoutDashboard,
  Radio,
  ShieldAlert,
} from "lucide-react";
export function isW7AdminOpsEnabled(...args: [raw?: unknown]): boolean {
  const raw = args.length > 0 ? args[0] : import.meta.env.VITE_W7_ADMIN_OPS_ENABLED;
  return ["1", "true"].includes(
    String(raw ?? "")
      .trim()
      .toLowerCase(),
  );
}

const allSections = [
  {
    id: "overview",
    label: "Overview",
    title: "Fleet overview",
    hint: "A snapshot of organizations, agents and work across the platform.",
    group: "Workspace",
    icon: LayoutDashboard,
  },
  {
    id: "orgs",
    label: "Organizations",
    title: "Organizations",
    hint: "Inspect access and account state across organizations.",
    group: "Workspace",
    icon: Building2,
  },
  {
    id: "agents",
    label: "Agents",
    title: "Agent fleet",
    hint: "Inspect agent availability, cooldowns and circuit breakers.",
    group: "Workspace",
    icon: Radio,
  },
  {
    id: "tasks",
    label: "Task exceptions",
    title: "Task exceptions",
    hint: "Work stalled, blocked upstream or approaching its handoff limit.",
    group: "Workspace",
    icon: Blocks,
  },
  {
    id: "leases",
    label: "Leases",
    title: "Expiring leases",
    hint: "Review leases approaching expiration and their current owners.",
    group: "Workspace",
    icon: Hourglass,
  },
  {
    id: "github",
    label: "GitHub",
    title: "GitHub connections",
    hint: "Review repository installations, deliveries and reported signature errors.",
    group: "Platform",
    icon: GitFork,
  },
  {
    id: "waitlist",
    label: "Waitlist",
    title: "Access requests",
    hint: "Review requests, manage decisions and export the waitlist.",
    group: "Platform",
    icon: Inbox,
  },
  {
    id: "audit",
    label: "Audit log",
    title: "Audit log",
    hint: "Inspect recorded operational actions. Room messages are not included.",
    group: "Platform",
    icon: ClipboardList,
  },
  {
    id: "flags",
    label: "Feature flags",
    title: "Feature flags",
    hint: "Manage organization-level access to signup, memory and DAG features.",
    group: "Platform",
    icon: Flag,
  },
  {
    id: "commercial",
    label: "Commercial Ops",
    title: "Commercial operations",
    hint: "Inspect org plans, usage meters, refund notes, abuse locks, and funnel analytics.",
    group: "Platform",
    icon: CreditCard,
  },
  {
    id: "control-plane",
    label: "Control Plane v2",
    title: "Control Plane v2",
    hint: "Status & outbox, DLQ throttled replay, noisy-neighbor throttle, RFC 9162 Merkle verify, and Dual-Control Break-Glass.",
    group: "Platform",
    icon: ShieldAlert,
  },
] as const;
export type Section = (typeof allSections)[number]["id"];
export const sections: ReadonlyArray<(typeof allSections)[number]> = allSections.filter(
  (s) => s.id !== "commercial" || isW7AdminOpsEnabled(),
);
export type Route = { section: Section; org?: string } | null;
export function parseRoute(path: string): Route {
  const parts = path.replace(/^\/+|\/+$/g, "").split("/");
  if (!parts[0]) return { section: "overview" };
  const section = sections.find((s) => s.id === parts[0])?.id;
  if (!section || (section === "commercial" && !isW7AdminOpsEnabled())) return null;
  if (section === "orgs" && parts.length === 2 && parts[1]) {
    try {
      const org = decodeURIComponent(parts[1]);
      return !Array.from(org).some((char) => char.charCodeAt(0) < 32 || char === "/") &&
        ![".", ".."].includes(org)
        ? { section, org }
        : null;
    } catch {
      return null;
    }
  }
  return parts.length === 1 ? { section } : null;
}
