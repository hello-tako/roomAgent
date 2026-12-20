import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  GitFork,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "../api/kumiro";
import { getStoredSession } from "../api/session";
import {
  forkReplayPack,
  getPublicRoomReplay,
  isV9FeatureDisabledError,
  type ForkReplayPackResponse,
  type PublicReplayStep,
  type PublicRoomReplay,
} from "../api/v9";
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_BASE, CONSOLE_URL, SITE_URL } from "../shared/constants";
import { ConvergenceRoomIcon, ZeroTrustHitlIcon } from "../shared/kumiro-icons";
import { ThemeToggle } from "../shared/theme";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";

type ReplayFilter = "all" | "agent" | "diff" | "approval";

function ReplayDiffBlock({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre
      tabIndex={0}
      aria-label="Code diff snippet"
      translate="no"
      className="notranslate mt-3 overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[11.5px] leading-5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
    >
      {lines.map((line, i) => {
        const cls =
          line.startsWith("+") && !line.startsWith("+++")
            ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
            : line.startsWith("-") && !line.startsWith("---")
              ? "bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
              : line.startsWith("@@")
                ? "text-[var(--k-accent)] font-semibold"
                : "text-[var(--k-text-secondary)]";
        return (
          <div key={i} className={`px-1.5 ${cls}`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function RoomReplayPage({
  inConsole = false,
  slugOverride,
}: {
  inConsole?: boolean;
  slugOverride?: string;
}) {
  const { slug: routeSlug } = useParams();
  const slug = slugOverride ?? routeSlug ?? "";
  const { pushToast } = useToast();

  const loadSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [replay, setReplay] = useState<PublicRoomReplay | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [filter, setFilter] = useState<ReplayFilter>("all");
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2>(1);

  const [forking, setForking] = useState(false);
  const [forkResult, setForkResult] = useState<ForkReplayPackResponse | null>(null);
  const [forkNotice, setForkNotice] = useState<string | null>(null);

  const loadReplay = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setNotFound(false);
    setLoadError(null);
    setForkResult(null);
    setForkNotice(null);
    if (!slug.trim()) {
      setReplay(null);
      setNotFound(true);
      setLoading(false);
      return;
    }
    try {
      const data = await getPublicRoomReplay(slug);
      if (seq !== loadSeqRef.current) return;
      setReplay(data);
      setCursor(Math.max(0, data.steps.length - 1));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (
        isV9FeatureDisabledError(err) ||
        (err instanceof ApiError && (err.status === 404 || err.code === "NOT_FOUND"))
      ) {
        setReplay(null);
        setNotFound(true);
      } else {
        setReplay(null);
        setLoadError(err instanceof Error ? err.message : "Could not load this replay.");
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    void loadReplay();
  }, [loadReplay]);

  useEffect(() => {
    if (replay) {
      document.title = `${replay.title} · Kumiro Replay`;
    }
  }, [replay]);

  const filteredSteps = useMemo<PublicReplayStep[]>(() => {
    if (!replay) return [];
    if (filter === "all") return replay.steps;
    return replay.steps.filter((s) => s.kind === filter);
  }, [filter, replay]);

  const clampedCursor = useMemo(() => {
    if (filteredSteps.length === 0) return 0;
    return Math.min(cursor, filteredSteps.length - 1);
  }, [cursor, filteredSteps.length]);

  useEffect(() => {
    if (!playing) return;
    if (filteredSteps.length <= 1 || clampedCursor >= filteredSteps.length - 1) {
      setPlaying(false);
      return;
    }
    const intervalMs = speed === 2 ? 950 : 1900;
    const timer = window.setInterval(() => {
      setCursor((prev) => Math.min(filteredSteps.length - 1, prev + 1));
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [clampedCursor, filteredSteps.length, playing, speed]);

  const visibleSteps = useMemo(
    () => filteredSteps.slice(0, clampedCursor + 1),
    [clampedCursor, filteredSteps],
  );
  const activeStep = filteredSteps[clampedCursor] ?? null;

  const handleTogglePlay = () => {
    if (filteredSteps.length <= 1) return;
    if (!playing && clampedCursor >= filteredSteps.length - 1) {
      setCursor(0);
    }
    setPlaying((v) => !v);
  };

  const redirectToConsoleLogin = (replaySlug: string) => {
    const nextUrl = `${CONSOLE_BASE}/replays/${encodeURIComponent(replaySlug)}`;
    const loginHref = `${CONSOLE_URL}/login?next=${encodeURIComponent(nextUrl)}`;
    setForkNotice("Sign in to your Kumiro workspace to fork this pack in 1 click.");
    if (typeof window !== "undefined") {
      window.location.assign(loginHref);
    }
  };

  const handleForkPack = async () => {
    if (!replay || forking) return;
    const session = getStoredSession();
    const activeOrgId = session?.orgId;
    if (!activeOrgId) {
      redirectToConsoleLogin(replay.slug);
      return;
    }

    setForking(true);
    setForkNotice(null);
    try {
      const res = await forkReplayPack(activeOrgId, replay.slug);
      setForkResult(res);
      pushToast({
        tone: "success",
        title: `Forked pack into #${res.room_name}`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !inConsole) {
        redirectToConsoleLogin(replay.slug);
      } else if (isV9FeatureDisabledError(err)) {
        const msg = "Replay pack forking is not enabled for this workspace.";
        setForkNotice(msg);
        pushToast({
          tone: "info",
          title: "Replay pack forking is unavailable",
          description: msg,
        });
      } else {
        const msg = err instanceof Error ? err.message : "Could not fork replay pack.";
        setForkNotice(msg);
        pushToast({ tone: "error", title: "Fork failed", description: msg });
      }
    } finally {
      setForking(false);
    }
  };

  const content = (
    <>
      {loading ? (
        <SkeletonRows rows={5} />
      ) : loadError ? (
        <EmptyState
          title="Could not load room replay"
          description={loadError}
          action={
            <button
              type="button"
              onClick={() => void loadReplay()}
              className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </button>
          }
        />
      ) : notFound || !replay ? (
        <EmptyState
          title="This replay is not available yet"
          description="This room replay is private, expired, not yet published, or unavailable on this workspace."
          action={
            inConsole ? (
              <Link
                to={`${CONSOLE_BASE}/rooms`}
                className="inline-flex items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Back to Rooms
              </Link>
            ) : SITE_URL ? (
              <a
                href={SITE_URL}
                className="inline-flex items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Back to Kumiro
              </a>
            ) : (
              <Link
                to="/"
                className="inline-flex items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Back to Kumiro
              </Link>
            )
          }
        />
      ) : (
        <>
          {/* Interactive Architecture Preview Banner (strictly explicit when preview) */}
          {replay.is_architecture_preview && (
            <div
              role="status"
              data-testid="replay-architecture-preview-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-2.5 text-[12.5px] text-[var(--k-text)]"
            >
              <span className="inline-flex items-center gap-2 font-medium">
                <Sparkles className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                <span>
                  <strong>Interactive Architecture Preview</strong> — Deterministic reference
                  workflow demonstrating Kumiro leases, Cloud Worktrees, and FIDO2 step-up.
                </span>
              </span>
              <Badge tone="accent">Reference Replay</Badge>
            </div>
          )}

          {/* Replay Hero + Verification + 1-Click Fork Pack CTA */}
          <section className="rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:p-6">
            <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  {replay.dlp_scrubbed ? (
                    <Badge tone="success">
                      <ShieldCheck className="h-3.5 w-3.5" />
                      DLP Scrubbed &amp; SHA-256 Verified
                    </Badge>
                  ) : (
                    <Badge tone="warning">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Unscrubbed Replay · SHA-256 Digest
                    </Badge>
                  )}
                  <Badge tone="violet">{replay.pack_name}</Badge>
                  <code
                    translate="no"
                    className="notranslate rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]"
                  >
                    {replay.merkle_root_sha256}
                  </code>
                </div>

                <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)] sm:text-[26px]">
                  {replay.title}
                </h1>
                <p className="max-w-3xl text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                  {replay.subtitle}
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {inConsole && <ThemeToggle compact />}
                <button
                  type="button"
                  disabled={forking}
                  data-testid="fork-pack-btn"
                  onClick={() => void handleForkPack()}
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <GitFork className="h-4 w-4" />
                  {forking ? "Forking Pack…" : "1-Click Fork Pack to Workspace"}
                </button>
              </div>
            </div>

            {forkResult && (
              <div
                role="status"
                data-testid="fork-pack-success"
                className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-4 py-2.5 text-[13px] text-[var(--k-text)]"
              >
                <span className="inline-flex items-center gap-2 font-medium">
                  <CheckCircle2 className="h-4 w-4 text-[var(--k-success)]" />
                  Forked pack into{" "}
                  <code translate="no" className="notranslate font-mono font-semibold">
                    #{forkResult.room_name}
                  </code>
                </span>
                <Link
                  to={`${CONSOLE_BASE}/rooms/${forkResult.room_id}`}
                  className="font-mono text-[12px] font-semibold text-[var(--k-accent)] hover:underline"
                >
                  Open Forked Room →
                </Link>
              </div>
            )}

            {forkNotice && (
              <p
                role="status"
                className="mt-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] text-[var(--k-text-secondary)]"
              >
                {forkNotice}
              </p>
            )}
          </section>

          {/* Interactive Playback & Scrubber Bar */}
          <section
            aria-label="Replay timeline controls"
            className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Previous step"
                  disabled={clampedCursor <= 0}
                  onClick={() => {
                    setPlaying(false);
                    setCursor((c) => Math.max(0, c - 1));
                  }}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] hover:border-[var(--k-accent-border)] disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  data-testid="replay-play-toggle"
                  aria-pressed={playing}
                  onClick={handleTogglePlay}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                >
                  {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  {playing ? "Pause" : "Play"}
                </button>

                <button
                  type="button"
                  aria-label="Next step"
                  disabled={clampedCursor >= filteredSteps.length - 1}
                  onClick={() => {
                    setPlaying(false);
                    setCursor((c) => Math.min(filteredSteps.length - 1, c + 1));
                  }}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] hover:border-[var(--k-accent-border)] disabled:opacity-40"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>

                <div
                  role="group"
                  aria-label="Playback speed"
                  className="ml-1 inline-flex rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-0.5"
                >
                  {([1, 2] as const).map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      aria-pressed={speed === rate}
                      onClick={() => setSpeed(rate)}
                      className={`rounded-lg px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                        speed === rate
                          ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      {rate}x
                    </button>
                  ))}
                </div>
              </div>

              {/* Filter Pills */}
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { id: "all", label: `All (${replay.steps.length})` },
                    { id: "agent", label: "Agent" },
                    { id: "diff", label: "Diff" },
                    { id: "approval", label: "Approval" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    aria-pressed={filter === f.id}
                    onClick={() => {
                      setFilter(f.id);
                      setPlaying(false);
                      setCursor(Math.max(0, replay.steps.length - 1));
                    }}
                    className={`rounded-xl px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                      filter === f.id
                        ? "bg-[var(--k-accent-soft)] font-semibold text-[var(--k-accent)]"
                        : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Scrubber Range */}
            <div className="flex flex-wrap items-center gap-3">
              <input
                type="range"
                aria-label="Timeline step scrubber"
                min={0}
                max={Math.max(0, filteredSteps.length - 1)}
                value={clampedCursor}
                onChange={(e) => {
                  setPlaying(false);
                  setCursor(Number(e.target.value));
                }}
                className="h-2 min-w-[160px] flex-1 cursor-pointer accent-[var(--k-accent)]"
              />
              <span className="font-mono text-[11.5px] font-semibold text-[var(--k-text-secondary)]">
                {`Step ${filteredSteps.length === 0 ? 0 : clampedCursor + 1} / ${filteredSteps.length}${activeStep ? ` · ${activeStep.timestamp}` : ""}`}
              </span>
            </div>
          </section>

          {/* Timeline Step Feed */}
          <section aria-label="Replay steps" className="space-y-3">
            {visibleSteps.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--k-border)] bg-[var(--k-surface)] p-6 text-center text-[13px] text-[var(--k-text-muted)]">
                No replay events match this filter.
              </div>
            ) : (
              visibleSteps.map((step, idx) => {
                const isCurrent = idx === visibleSteps.length - 1;
                const brandId = resolveAgentBrandId(step.actor_name);
                return (
                  <article
                    key={step.event_id}
                    className={`rounded-2xl border p-4 shadow-[var(--k-shadow-xs)] transition-colors ${
                      isCurrent
                        ? "border-[var(--k-accent-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]"
                        : "border-[var(--k-border)] bg-[var(--k-surface)]/90"
                    }`}
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <div className="mt-0.5 shrink-0">
                          {step.kind === "approval" ? (
                            <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]">
                              <ZeroTrustHitlIcon size={18} />
                            </span>
                          ) : (
                            <AgentBadgeAvatar brandId={brandId} size={32} />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[13.5px] font-semibold text-[var(--k-text)]">
                              {step.actor_name}
                            </span>
                            <span className="text-[11.5px] text-[var(--k-text-muted)]">
                              {step.actor_role}
                            </span>
                            <Badge
                              tone={
                                step.kind === "approval"
                                  ? "success"
                                  : step.kind === "diff"
                                    ? "cyan"
                                    : "accent"
                              }
                            >
                              {step.kind === "diff" && <Code2 className="h-3 w-3" />}
                              {step.kind === "agent" && <ConvergenceRoomIcon size={12} />}
                              {step.kind.toUpperCase()}
                            </Badge>
                          </div>
                          <h2 className="mt-1 text-[14.5px] font-semibold text-[var(--k-text)]">
                            {step.summary}
                          </h2>
                          <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                            {step.body}
                          </p>

                          {step.lease_paths && step.lease_paths.length > 0 && (
                            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                              <Badge tone="accent">LEASED</Badge>
                              {step.lease_paths.map((p) => (
                                <code
                                  key={p}
                                  translate="no"
                                  className="notranslate rounded-md border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--k-accent)]"
                                >
                                  {p}
                                </code>
                              ))}
                            </div>
                          )}

                          {step.diff && <ReplayDiffBlock diff={step.diff} />}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          {step.timestamp}
                        </span>
                        <code
                          translate="no"
                          className="notranslate rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5"
                        >
                          seq #{step.seq}
                        </code>
                        <code
                          translate="no"
                          className="notranslate rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5"
                        >
                          {step.sha256}
                        </code>
                      </div>
                    </div>
                  </article>
                );
              })
            )}
          </section>
        </>
      )}
    </>
  );

  if (inConsole) {
    return <div className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">{content}</div>;
  }

  return (
    <div className="min-h-screen bg-[var(--k-bg)] text-[var(--k-text)]">
      <header className="sticky top-0 z-30 border-b border-[var(--k-border)] bg-[var(--k-header-bg)] backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            {SITE_URL ? (
              <a href={SITE_URL} aria-label="Kumiro Home" className="shrink-0">
                <KumiroWordmark size={22} />
              </a>
            ) : (
              <Link to="/" aria-label="Kumiro Home" className="shrink-0">
                <KumiroWordmark size={22} />
              </Link>
            )}
            <span className="hidden h-4 w-px bg-[var(--k-border)] sm:inline-block" />
            <span className="hidden truncate font-mono text-[11px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase sm:inline">
              Public Room Replay
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <ThemeToggle compact />
            <a
              href={`${CONSOLE_URL}/login`}
              className="inline-flex items-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
            >
              Open Console
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">{content}</main>
    </div>
  );
}

export default RoomReplayPage;
