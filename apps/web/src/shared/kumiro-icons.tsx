import type { SVGProps } from "react";

export interface KumiroIconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

function IconFrame({ size = 20, className, children, ...rest }: KumiroIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
      {...rest}
    >
      {children}
    </svg>
  );
}

/* ======================== Core Orchestration Icons (10) ======================== */

/** Convergence Room: multiple agent vectors converging into a deterministic chamber. */
export function ConvergenceRoomIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3" y="3" width="18" height="18" rx="4.5" fill="currentColor" fillOpacity="0.1" />
      <path d="M8.5 7.5v9" />
      <path d="M16.5 7.5 11.5 12l5 4.5" />
      <path d="M11.5 10.2 13.3 12l-1.8 1.8-1.8-1.8 1.8-1.8Z" fill="currentColor" stroke="none" />
    </IconFrame>
  );
}

/** Orchestrator Node: central prism hub linked to three multi-vendor satellite agents. */
export function OrchestratorNodeIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <polygon
        points="12,7 16.5,9.6 16.5,14.4 12,17 7.5,14.4 7.5,9.6"
        fill="currentColor"
        fillOpacity="0.14"
      />
      <circle cx="12" cy="3.5" r="1.5" fill="currentColor" />
      <circle cx="4.5" cy="18" r="1.5" fill="currentColor" />
      <circle cx="19.5" cy="18" r="1.5" fill="currentColor" />
      <path d="M12 5v2M7.5 14.4 5.8 16.8M16.5 14.4l1.7 2.4" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </IconFrame>
  );
}

/** Deterministic Path Lease: scoped file region guarded by an atomic TTL lock. */
export function DeterministicLeaseIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path d="M6 3.5h7.5L18 8v4" />
      <path d="M6 3.5A1.5 1.5 0 0 0 4.5 5v14A1.5 1.5 0 0 0 6 20.5h4.5" />
      <path d="M13.5 3.5V8H18" />
      <rect
        x="12.5"
        y="13.5"
        width="7.5"
        height="6.5"
        rx="1.75"
        fill="currentColor"
        fillOpacity="0.16"
      />
      <path d="M14.5 13.5V12a1.75 1.75 0 0 1 3.5 0v1.5" />
      <path d="M7.5 11.5h3.5M7.5 15h2.5" />
    </IconFrame>
  );
}

/** CRDT Live Stage: shared multiplayer canvas with live concurrent agent cursors. */
export function CrdtLiveStageIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" fill="currentColor" fillOpacity="0.09" />
      <path d="M10.5 4v16" />
      <path d="M6 8.5h2M6 12h2M6 15.5h2" />
      <path d="M13.5 8.5h4.5" />
      <path d="m14 12.2 4.5 1.7-2 1-1 2-1.5-4.7Z" fill="currentColor" fillOpacity="0.22" />
    </IconFrame>
  );
}

/** Glass-Box Thought Stream: transparent reasoning prism with observable trace pulse. */
export function GlassBoxThoughtIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M12 2.75 20 7.25v9.5L12 21.25 4 16.75v-9.5L12 2.75Z"
        fill="currentColor"
        fillOpacity="0.1"
      />
      <path d="M4 7.25 12 11.75l8-4.5M12 11.75v9.5" strokeOpacity="0.55" />
      <path d="M7.2 13.2h2.2l1.3-2.4 1.6 3.6 1.3-2.2h3.2" />
    </IconFrame>
  );
}

/** Zero-Trust HITL Gate: cryptographic verification shield with human approval mark. */
export function ZeroTrustHitlIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M12 2.75 19.5 6v5.75c0 4.65-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.85-7.5-9.5V6L12 2.75Z"
        fill="currentColor"
        fillOpacity="0.12"
      />
      <path d="m8.75 12.25 2.25 2.25 4.5-4.75" />
    </IconFrame>
  );
}

/** FinOps Circuit Breaker: metered threshold arc and instant trip cutoff switch. */
export function FinOpsBreakerIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path d="M4.5 16.5a8 8 0 1 1 15 0" fill="currentColor" fillOpacity="0.09" />
      <path d="M12 12.5 15.5 8.5" />
      <circle cx="12" cy="13.25" r="2" fill="currentColor" fillOpacity="0.2" />
      <path d="M7 19.5h10" />
      <path d="M9.5 19.5v-2.25M14.5 19.5v-2.25" />
    </IconFrame>
  );
}

/** Cloud Worktree Sandbox: network-isolated container housing a clean git branch. */
export function CloudWorktreeIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M7 18.5h10.25a3.75 3.75 0 0 0 .5-7.46A5.25 5.25 0 0 0 7.6 9.6 3.5 3.5 0 0 0 7 18.5Z"
        fill="currentColor"
        fillOpacity="0.11"
      />
      <circle cx="9.5" cy="13.5" r="1.2" />
      <circle cx="14.5" cy="12" r="1.2" />
      <path d="M9.5 14.7v2.3M14.5 13.2c0 1.4-1.2 1.8-5 1.8" />
    </IconFrame>
  );
}

/** Immutable Merkle Audit Chain: verifiable hash tree rooted at an integrity diamond. */
export function MerkleAuditIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <polygon points="12,3 15.2,6.2 12,9.4 8.8,6.2" fill="currentColor" fillOpacity="0.18" />
      <rect x="4" y="15.5" width="4.5" height="4.5" rx="1" fill="currentColor" fillOpacity="0.12" />
      <rect
        x="9.75"
        y="15.5"
        width="4.5"
        height="4.5"
        rx="1"
        fill="currentColor"
        fillOpacity="0.12"
      />
      <rect
        x="15.5"
        y="15.5"
        width="4.5"
        height="4.5"
        rx="1"
        fill="currentColor"
        fillOpacity="0.12"
      />
      <path d="M12 9.4v6.1M10.2 8.2 6.25 15.5M13.8 8.2l3.95 7.3" />
    </IconFrame>
  );
}

/** Ordered Sequence Stream: monotonic room seq timeline with live markers. */
export function SequenceStreamIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path d="M6.5 4v16" strokeOpacity="0.45" />
      <circle cx="6.5" cy="6.5" r="2" fill="currentColor" fillOpacity="0.2" />
      <circle cx="6.5" cy="12" r="2" fill="currentColor" fillOpacity="0.2" />
      <circle cx="6.5" cy="17.5" r="2" fill="currentColor" fillOpacity="0.2" />
      <path d="M11.5 6.5h8.5M11.5 12h6.5M11.5 17.5h8.5" />
    </IconFrame>
  );
}

/* ======================== Protocol Badges (6) ======================== */

/** MCP Protocol: bidirectional Streamable HTTP tool & room bridge. */
export function ProtocolMcpIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3" y="7" width="6.5" height="10" rx="2" fill="currentColor" fillOpacity="0.14" />
      <rect x="14.5" y="7" width="6.5" height="10" rx="2" fill="currentColor" fillOpacity="0.14" />
      <path d="M9.5 10h5M14.5 14h-5" />
      <path d="m13 8.5 1.5 1.5-1.5 1.5M11 12.5 9.5 14l1.5 1.5" />
    </IconFrame>
  );
}

/** A2A v1.0 Protocol: horizontal peer-to-peer agent delegation diamonds. */
export function ProtocolA2aIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <polygon points="6.5,8.5 10,12 6.5,15.5 3,12" fill="currentColor" fillOpacity="0.16" />
      <polygon points="17.5,8.5 21,12 17.5,15.5 14,12" fill="currentColor" fillOpacity="0.16" />
      <path d="M9.5 8.2a5.5 5.5 0 0 1 5 0" />
      <path d="M14.5 15.8a5.5 5.5 0 0 1-5 0" />
    </IconFrame>
  );
}

/** ACP Protocol: IDE-to-CLI session socket and prompt bracket. */
export function ProtocolAcpIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="3" fill="currentColor" fillOpacity="0.1" />
      <path d="m7.5 9.5 3 2.5-3 2.5" />
      <path d="M12.5 14.5h4" />
    </IconFrame>
  );
}

/** Webhook Protocol: cryptographically signed event dispatch arc. */
export function ProtocolWebhookIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <circle cx="12" cy="6.5" r="2.25" fill="currentColor" fillOpacity="0.18" />
      <circle cx="6.5" cy="16.5" r="2.25" fill="currentColor" fillOpacity="0.18" />
      <circle cx="17.5" cy="16.5" r="2.25" fill="currentColor" fillOpacity="0.18" />
      <path d="M10.7 8.5 7.8 14.4M13.3 8.5l2.9 5.9M8.75 16.5h6.5" />
    </IconFrame>
  );
}

/** Cloud Runner: managed edge worker capsule with rapid token pulse. */
export function ProtocolCloudRunnerIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="4" y="4" width="16" height="16" rx="4" fill="currentColor" fillOpacity="0.1" />
      <path
        d="m13 6.75-4.5 5.75h3.5l-1 4.75 4.5-5.75h-3.5l1-4.75Z"
        fill="currentColor"
        fillOpacity="0.2"
      />
    </IconFrame>
  );
}

/** Local Bridge: desktop workstation synced securely to Kumiro cloud room. */
export function ProtocolLocalBridgeIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3.5" y="5" width="17" height="11" rx="2.25" fill="currentColor" fillOpacity="0.11" />
      <path d="M8.5 19h7M12 16v3" />
      <path d="M8 10.5h8" />
      <circle cx="16" cy="10.5" r="1" fill="currentColor" stroke="none" />
    </IconFrame>
  );
}

/* ======================== 8 Industry Pack Emblems ======================== */

/** Dev Pack: deterministic coding & PR merge pipeline. */
export function PackDevIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3" y="3.5" width="18" height="17" rx="3.5" fill="currentColor" fillOpacity="0.09" />
      <path d="m9 9-3 3 3 3M15 9l3 3-3 3M13 8.5l-2 7" />
    </IconFrame>
  );
}

/** Creator Pack: storyboard & multimedia production timeline. */
export function PackCreatorIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3.5" y="4.5" width="17" height="12" rx="2.5" fill="currentColor" fillOpacity="0.1" />
      <polygon points="10.25,8.25 15,10.5 10.25,12.75" fill="currentColor" fillOpacity="0.28" />
      <path d="M4.5 19.5h15M9.5 17.75v3.5" />
    </IconFrame>
  );
}

/** Agency Pack: multi-client campaign stage & spatial pin review. */
export function PackAgencyIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect
        x="3.5"
        y="3.5"
        width="7.5"
        height="7.5"
        rx="2"
        fill="currentColor"
        fillOpacity="0.14"
      />
      <rect x="13" y="3.5" width="7.5" height="7.5" rx="2" fill="currentColor" fillOpacity="0.08" />
      <rect x="3.5" y="13" width="7.5" height="7.5" rx="2" fill="currentColor" fillOpacity="0.08" />
      <path
        d="M16.75 13.25a2.75 2.75 0 0 1 2.75 2.75c0 2-2.75 4.5-2.75 4.5S14 18 14 16a2.75 2.75 0 0 1 2.75-2.75Z"
        fill="currentColor"
        fillOpacity="0.18"
      />
    </IconFrame>
  );
}

/** Commerce Pack: catalog optimization & revenue calendar grid. */
export function PackCommerceIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M5 8.5h14l-1.2 10.25a2 2 0 0 1-2 1.75H8.2a2 2 0 0 1-2-1.75L5 8.5Z"
        fill="currentColor"
        fillOpacity="0.11"
      />
      <path d="M8.75 8.5V6.75a3.25 3.25 0 0 1 6.5 0V8.5" />
      <path d="m9.5 14.5 2-2 1.5 1.5 2-2.5" />
    </IconFrame>
  );
}

/** Ops Pack: automated runbooks, incident triage, and SLA orchestration. */
export function PackOpsIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <circle cx="12" cy="12" r="8.5" fill="currentColor" fillOpacity="0.09" />
      <path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3" />
      <polygon points="12,8.25 15.25,12 12,15.75 8.75,12" fill="currentColor" fillOpacity="0.22" />
    </IconFrame>
  );
}

/** Support Pack: customer resolution desk with escalation guardrails. */
export function PackSupportIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M4.5 6.5a2.5 2.5 0 0 1 2.5-2.5h10a2.5 2.5 0 0 1 2.5 2.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16H7a2.5 2.5 0 0 1-2.5-2.5v-7Z"
        fill="currentColor"
        fillOpacity="0.11"
      />
      <path d="m9.25 10.25 1.85 1.85 3.65-3.85" />
    </IconFrame>
  );
}

/** Finance Pack: verifiable reconciliation ledger & approval seal. */
export function PackFinanceIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3.5" y="4" width="17" height="16" rx="3" fill="currentColor" fillOpacity="0.1" />
      <path d="M7.5 15.5V12M12 15.5V8.5M16.5 15.5v-5" />
      <path d="M7 8.5h2.5" />
    </IconFrame>
  );
}

/** Research Pack: citation graph lens & rubric verification gate. */
export function PackResearchIcon(props: KumiroIconProps) {
  return (
    <IconFrame {...props}>
      <circle cx="10.75" cy="10.75" r="6.25" fill="currentColor" fillOpacity="0.12" />
      <path d="m15.5 15.5 4.75 4.75" />
      <path d="M8.5 10.75h4.5M10.75 8.5v4.5" />
    </IconFrame>
  );
}

/* ======================== Lookup Maps ======================== */

export const PACK_ICON_MAP = {
  dev: PackDevIcon,
  creator: PackCreatorIcon,
  agency: PackAgencyIcon,
  commerce: PackCommerceIcon,
  ops: PackOpsIcon,
  support: PackSupportIcon,
  finance: PackFinanceIcon,
  research: PackResearchIcon,
} as const;

export type PackIconId = keyof typeof PACK_ICON_MAP;

export function PackIcon({
  id,
  size = 20,
  className,
}: {
  id: string;
  size?: number;
  className?: string;
}) {
  const normalized = id.toLowerCase();
  const Icon =
    normalized in PACK_ICON_MAP ? PACK_ICON_MAP[normalized as PackIconId] : ConvergenceRoomIcon;
  return <Icon size={size} className={className} />;
}
