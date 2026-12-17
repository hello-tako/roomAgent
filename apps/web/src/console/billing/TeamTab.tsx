import { Check, Copy, MailPlus, RefreshCw, Shield, Trash2, Users } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ConfirmDialog } from "../../../../../packages/ui/src/ConfirmDialog";
import {
  errorText,
  inviteWorkspaceMember,
  listWorkspaceTeam,
  removeWorkspaceMember,
  revokeWorkspaceInvite,
  updateWorkspaceMemberRole,
  type TeamInvite,
  type TeamMember,
  type TeamMemberRole,
  type TeamSeatUsage,
} from "../../api/kumiro";
import { Badge, EmptyState, SkeletonRows } from "../../shared/ui";

const MEMBER_ROLES: readonly TeamMemberRole[] = ["owner", "admin", "billing", "member", "guest"];
const INVITE_ROLES: readonly TeamMemberRole[] = ["member", "admin", "guest", "owner"];

type RecentInviteMeta = {
  email: string;
  invite_token: string;
};

type PendingConfirm =
  | { kind: "remove_member"; member: TeamMember }
  | { kind: "revoke_invite"; invite: TeamInvite; label: string }
  | null;

function normalizeRole(role: string): TeamMemberRole {
  if (
    role === "owner" ||
    role === "admin" ||
    role === "billing" ||
    role === "member" ||
    role === "guest"
  ) {
    return role;
  }
  if (role === "viewer") return "guest";
  return "member";
}

function roleLabel(role: TeamMemberRole): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "admin":
      return "Admin";
    case "billing":
      return "Billing";
    case "member":
      return "Member";
    case "guest":
      return "Guest";
  }
}

function roleTone(
  role: TeamMemberRole,
): "neutral" | "accent" | "violet" | "cyan" | "success" | "warning" | "danger" {
  switch (role) {
    case "owner":
      return "accent";
    case "admin":
      return "violet";
    case "billing":
      return "cyan";
    case "guest":
      return "warning";
    case "member":
      return "neutral";
  }
}

function formatExpiry(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return iso.slice(0, 10);
  }
}

function buildInviteLink(token: string): string {
  const path = `/app/invite/${encodeURIComponent(token)}`;
  if (typeof window === "undefined") return path;
  const origin = typeof window.location?.origin === "string" ? window.location.origin : "";
  if (!origin || origin === "null") return path;
  return `${origin.replace(/\/+$/, "")}${path}`;
}

export function TeamTab({ orgId }: { orgId: string }) {
  const uid = useId();
  const emailInputId = `${uid}-invite-email`;
  const roleSelectId = `${uid}-invite-role`;

  const [members, setMembers] = useState<TeamMember[]>([]);
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [seats, setSeats] = useState<TeamSeatUsage | null>(null);
  const [canManageInvites, setCanManageInvites] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<TeamMemberRole>("member");
  const [inviteBusy, setInviteBusy] = useState(false);

  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>(null);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);
  const [recentInvites, setRecentInvites] = useState<Record<string, RecentInviteMeta>>({});
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const data = await listWorkspaceTeam(orgId);
      setMembers(data.members);
      setInvites(data.invites);
      setSeats(data.seats);
      setCanManageInvites(data.canManageInvites);
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err, "Could not load workspace team."));
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    setRecentInvites({});
    setFeedback(null);
    setActionError(null);
    void load();
  }, [load, orgId]);

  const activeMembers = useMemo(
    () =>
      members
        .filter((m) => m.status === "active")
        .sort((a, b) => {
          if (a.is_primary_owner && !b.is_primary_owner) return -1;
          if (!a.is_primary_owner && b.is_primary_owner) return 1;
          return (a.display_name || a.user_id).localeCompare(b.display_name || b.user_id);
        }),
    [members],
  );

  const activeOwnerCount = useMemo(
    () =>
      activeMembers.filter((m) => m.is_primary_owner || normalizeRole(m.role) === "owner").length,
    [activeMembers],
  );

  const seatLimitReached = seats !== null && seats.limit !== null && seats.used >= seats.limit;

  const handleInviteSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = inviteEmail.trim().toLowerCase();
    if (!trimmed || !trimmed.includes("@")) {
      setActionError("Enter a valid email address.");
      return;
    }
    setInviteBusy(true);
    setActionError(null);
    setFeedback(null);
    try {
      const created = await inviteWorkspaceMember(orgId, { email: trimmed, role: inviteRole });
      setRecentInvites((prev) => ({
        ...prev,
        [created.invite_id]: { email: trimmed, invite_token: created.invite_token },
      }));
      setInviteEmail("");
      setFeedback(
        created.email_queued === false
          ? `Invitation created for ${trimmed}. Copy the invite link below to share it directly.`
          : `Invitation sent to ${trimmed}.`,
      );
      await load();
    } catch (err) {
      setActionError(errorText(err, "Could not send invitation."));
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRoleChange = async (member: TeamMember, nextRole: TeamMemberRole) => {
    const currentRole = normalizeRole(member.role);
    if (currentRole === nextRole) return;
    setBusyUserId(member.user_id);
    setActionError(null);
    setFeedback(null);
    try {
      await updateWorkspaceMemberRole(orgId, member.user_id, nextRole);
      setMembers((prev) =>
        prev.map((row) => (row.user_id === member.user_id ? { ...row, role: nextRole } : row)),
      );
      setFeedback(
        `Updated ${member.display_name || member.email || member.user_id} to ${roleLabel(nextRole)}.`,
      );
    } catch (err) {
      setActionError(errorText(err, "Could not update member role."));
    } finally {
      setBusyUserId(null);
    }
  };

  const handleCopyInviteLink = async (inviteId: string, token: string) => {
    setActionError(null);
    const link = buildInviteLink(token);
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(link);
      setCopiedInviteId(inviteId);
      setFeedback("Invite link copied to clipboard.");
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedInviteId((curr) => (curr === inviteId ? null : curr));
      }, 2500);
    } catch {
      setActionError(`Copy this invite link manually: ${link}`);
    }
  };

  const handleConfirmAction = async () => {
    if (!pendingConfirm) return;
    setConfirmBusy(true);
    setActionError(null);
    setFeedback(null);
    try {
      if (pendingConfirm.kind === "remove_member") {
        const target = pendingConfirm.member;
        await removeWorkspaceMember(orgId, target.user_id);
        setFeedback(`Removed ${target.display_name || target.email || target.user_id}.`);
      } else {
        const target = pendingConfirm.invite;
        await revokeWorkspaceInvite(orgId, target.invite_id);
        setRecentInvites((prev) => {
          if (!(target.invite_id in prev)) return prev;
          const next = { ...prev };
          delete next[target.invite_id];
          return next;
        });
        setFeedback(`Cancelled invitation for ${pendingConfirm.label}.`);
      }
      setPendingConfirm(null);
      await load();
    } catch (err) {
      setActionError(
        errorText(
          err,
          pendingConfirm.kind === "remove_member"
            ? "Could not remove member."
            : "Could not cancel invitation.",
        ),
      );
      setPendingConfirm(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <div data-testid="team-tab" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
            <h2 className="text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
              Team &amp; seats
            </h2>
          </div>
          {seats !== null ? (
            <p
              data-testid="team-seat-summary"
              className="mt-1 text-[13px] text-[var(--k-text-secondary)]"
            >
              {seats.limit !== null
                ? `${seats.used} / ${seats.limit} seats used`
                : `${seats.used} ${seats.used === 1 ? "seat" : "seats"} used`}
              {seats.pending > 0 ? ` (${seats.active} active, ${seats.pending} pending)` : ""}
            </p>
          ) : (
            <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">
              Manage workspace members, roles, and pending email invitations.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Refresh team list"
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-hover)] disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh
          </button>
          <Link
            to="/app/billing"
            className={`inline-flex min-h-[44px] items-center justify-center rounded-xl px-4 py-2 text-[13px] font-semibold transition-colors ${
              seatLimitReached
                ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
                : "border border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
            }`}
          >
            {seatLimitReached ? "Upgrade seats" : "Manage billing"}
          </Link>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          data-testid="team-feedback"
          className="rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-4 py-3 text-[13px] text-[var(--k-success)]"
        >
          {feedback}
        </div>
      )}

      {(actionError || loadError) && (
        <div
          role="alert"
          data-testid="team-error"
          className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-3 text-[13px] text-[var(--k-danger)]"
        >
          {actionError ?? loadError}
        </div>
      )}

      {canManageInvites && (
        <section className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
          <div className="flex items-center gap-2">
            <MailPlus className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
            <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
              Invite by email
            </h3>
          </div>
          <form
            data-testid="team-invite-form"
            onSubmit={(e) => void handleInviteSubmit(e)}
            className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end"
          >
            <div className="min-w-0 flex-1">
              <label
                htmlFor={emailInputId}
                className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
              >
                Email address
              </label>
              <input
                id={emailInputId}
                data-testid="team-invite-email"
                type="email"
                required
                autoComplete="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="teammate@team.example"
                disabled={inviteBusy}
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] disabled:opacity-50"
              />
            </div>
            <div className="sm:w-44">
              <label
                htmlFor={roleSelectId}
                className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
              >
                Role
              </label>
              <select
                id={roleSelectId}
                data-testid="team-invite-role"
                aria-label="Invite role"
                value={inviteRole}
                onChange={(e) => setInviteRole(normalizeRole(e.target.value))}
                disabled={inviteBusy}
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] disabled:opacity-50"
              >
                {INVITE_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {roleLabel(role)}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              data-testid="team-invite-submit"
              disabled={inviteBusy}
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              {inviteBusy ? "Sending…" : "Send invite"}
            </button>
          </form>
          <p className="mt-2.5 text-[12px] text-[var(--k-text-muted)]">
            Need billing-only access? Invite as Guest, then switch their role to Billing once they
            join.
          </p>
        </section>
      )}

      <section className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
            <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
              Active members
            </h3>
          </div>
          <Badge tone="neutral">{activeMembers.length}</Badge>
        </div>

        <div className="mt-4">
          {loading ? (
            <SkeletonRows rows={3} />
          ) : activeMembers.length === 0 ? (
            <EmptyState
              title="No active members"
              description="Invite a teammate by email to start collaborating in this workspace."
            />
          ) : (
            <div data-testid="team-members-list" className="space-y-2.5">
              {activeMembers.map((member) => {
                const role = normalizeRole(member.role);
                const label = member.display_name || member.email || member.user_id;
                const isLastOwner =
                  member.is_primary_owner === true || (role === "owner" && activeOwnerCount <= 1);
                const roleBusy = busyUserId === member.user_id;

                return (
                  <div
                    key={member.user_id}
                    data-testid={`team-member-row-${member.user_id}`}
                    className="flex flex-col gap-3 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] p-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[14px] font-semibold text-[var(--k-text)]">
                          {member.display_name || member.user_id}
                        </span>
                        <Badge tone={roleTone(role)}>{role}</Badge>
                        {member.is_primary_owner && <Badge tone="neutral">primary</Badge>}
                      </div>
                      {member.email && (
                        <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--k-text-muted)]">
                          {member.email}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        data-testid={`team-member-role-${member.user_id}`}
                        aria-label={`Role for ${label}`}
                        value={role}
                        disabled={isLastOwner || roleBusy || !canManageInvites}
                        onChange={(e) =>
                          void handleRoleChange(member, normalizeRole(e.target.value))
                        }
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] disabled:opacity-50"
                      >
                        {MEMBER_ROLES.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        data-testid={`team-member-remove-${member.user_id}`}
                        aria-label={`Remove ${label}`}
                        disabled={isLastOwner || roleBusy || !canManageInvites}
                        onClick={() => setPendingConfirm({ kind: "remove_member", member })}
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-danger)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Remove
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {(canManageInvites || invites.length > 0) && (
        <section className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
              Pending invites
            </h3>
            <Badge tone="neutral">{invites.length}</Badge>
          </div>

          <div className="mt-4">
            {loading ? (
              <SkeletonRows rows={2} />
            ) : invites.length === 0 ? (
              <p className="text-[13px] text-[var(--k-text-muted)]">No pending invitations.</p>
            ) : (
              <div className="overflow-x-auto">
                <table
                  data-testid="team-invites-table"
                  className="w-full min-w-[520px] border-collapse text-left text-[13px]"
                >
                  <thead>
                    <tr className="border-b border-[var(--k-border-subtle)] text-[11.5px] font-semibold tracking-[0.04em] text-[var(--k-text-muted)] uppercase">
                      <th scope="col" className="pr-3 pb-2.5">
                        Email
                      </th>
                      <th scope="col" className="px-3 pb-2.5">
                        Role
                      </th>
                      <th scope="col" className="px-3 pb-2.5">
                        Expires
                      </th>
                      <th scope="col" className="pb-2.5 pl-3 text-right">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--k-border-subtle)]">
                    {invites.map((invite) => {
                      const recent = recentInvites[invite.invite_id];
                      const displayEmail = invite.email ?? recent?.email ?? null;
                      const token = invite.invite_token ?? recent?.invite_token;
                      const role = normalizeRole(invite.role);
                      const label = displayEmail ?? invite.invite_id;

                      return (
                        <tr
                          key={invite.invite_id}
                          data-testid={`team-invite-row-${invite.invite_id}`}
                        >
                          <td className="py-3 pr-3 font-medium text-[var(--k-text)]">
                            {displayEmail ?? (
                              <span className="text-[var(--k-text-muted)]">Email protected</span>
                            )}
                          </td>
                          <td className="px-3 py-3">
                            <Badge tone={roleTone(role)}>{role}</Badge>
                          </td>
                          <td
                            className="px-3 py-3 font-mono text-[12px] text-[var(--k-text-secondary)]"
                            title={invite.expires_at}
                          >
                            {formatExpiry(invite.expires_at)}
                          </td>
                          <td className="py-3 pl-3 text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-2">
                              {token && (
                                <button
                                  type="button"
                                  data-testid={`team-invite-copy-${invite.invite_id}`}
                                  onClick={() => void handleCopyInviteLink(invite.invite_id, token)}
                                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
                                >
                                  {copiedInviteId === invite.invite_id ? (
                                    <>
                                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                      Copied
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                      Copy invite link
                                    </>
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid={`team-invite-cancel-${invite.invite_id}`}
                                aria-label={`Cancel invite for ${label}`}
                                onClick={() =>
                                  setPendingConfirm({
                                    kind: "revoke_invite",
                                    invite,
                                    label,
                                  })
                                }
                                className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-danger)] hover:opacity-90"
                              >
                                Cancel invite
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      <ConfirmDialog
        open={pendingConfirm !== null}
        title={pendingConfirm?.kind === "remove_member" ? "Remove member?" : "Cancel invitation?"}
        description={
          pendingConfirm?.kind === "remove_member"
            ? `Remove ${pendingConfirm.member.display_name || pendingConfirm.member.email || pendingConfirm.member.user_id} from this workspace? Their active sessions and API tokens for this workspace will be revoked immediately.`
            : pendingConfirm
              ? `Cancel the pending invitation for ${pendingConfirm.label}? The invite link will immediately stop working and the reserved seat will be released.`
              : ""
        }
        confirmLabel={pendingConfirm?.kind === "remove_member" ? "Remove member" : "Cancel invite"}
        cancelLabel="Keep"
        tone="danger"
        busy={confirmBusy}
        onConfirm={handleConfirmAction}
        onCancel={() => setPendingConfirm(null)}
      />
    </div>
  );
}
