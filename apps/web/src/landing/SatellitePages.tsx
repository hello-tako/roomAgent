import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Loader2,
  Mail,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import commerceMd from "../../../../docs/legal/commerce.md?raw";
import privacyMd from "../../../../docs/legal/privacy.md?raw";
import refundMd from "../../../../docs/legal/refund.md?raw";
import termsMd from "../../../../docs/legal/terms.md?raw";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  type AgentBrandId,
} from "../shared/agent-logos";
import { PLANS, formatStorageBytes, formatUsd } from "../../../../packages/domain/src/plans";
import { readReferralCode, rememberReferralCode } from "../api/session-probe";
import {
  BRAND_URLS,
  CONSOLE_URL,
  isSignupEnabled,
  PRICING_NUMBERS,
  SUPPORT_EMAIL,
} from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  CloudWorktreeIcon,
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  MerkleAuditIcon,
  OrchestratorNodeIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { useSafeTheme } from "../shared/theme";
import { Badge, navigateWithTransition } from "../shared/ui";
import { LegalMarkdown } from "./legal-markdown";

/** Reviewed legal texts (docs/legal) are the single source for these pages. */
const LEGAL_SOURCES = {
  privacy: privacyMd,
  terms: termsMd,
  refund: refundMd,
  commerce: commerceMd,
} as const;

function usePageMeta(title: string, description: string) {
  useEffect(() => {
    document.title = `${title} · Kumiro`;
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute("content", description);
  }, [title, description]);
}

type CompareCell = {
  label: string;
  included?: boolean;
};

type CompareRow = {
  key: string;
  label: string;
  free: CompareCell;
  pro: CompareCell;
  team: CompareCell;
};

function CompareCellValue({
  cell,
  emphasis = "default",
}: {
  cell: CompareCell;
  emphasis?: "default" | "accent" | "violet";
}) {
  if (cell.included) {
    const toneClass =
      emphasis === "accent"
        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
        : emphasis === "violet"
          ? "border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]"
          : "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]";
    return (
      <span
        data-included="true"
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium ${toneClass}`}
      >
        <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{cell.label}</span>
      </span>
    );
  }
  return <span data-included="false">{cell.label}</span>;
}

const REF_CODE_RE = /^[A-Za-z0-9_-]{2,64}$/;
const TURNSTILE_SCRIPT_ID = "cf-turnstile-script";
const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], iframe, [tabindex="0"]';

interface TurnstileRenderOptions {
  sitekey: string;
  action: string;
  theme: "light" | "dark" | "auto";
  callback: (token: string) => void;
  "expired-callback": () => void;
  "error-callback": () => void;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

function getTurnstile(): TurnstileApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { turnstile?: TurnstileApi }).turnstile;
}

type ContactSalesCopy = {
  heading: string;
  body: string;
  cta: string;
  modalTitle: string;
  modalSubtitle: string;
  close: string;
  cancel: string;
  optional: string;
  nameLabel: string;
  namePlaceholder: string;
  emailLabel: string;
  companyLabel: string;
  companyPlaceholder: string;
  teamSizeLabel: string;
  messageLabel: string;
  messagePlaceholder: string;
  submit: string;
  submitting: string;
  successTitle: string;
  successBody: string;
  referenceLabel: string;
  done: string;
  validationError: string;
  teamSizeError: string;
  rateLimitError: string;
  serverError: string;
  networkError: string;
  verificationPending: string;
  verificationExpired: string;
  verificationError: string;
  verificationUnavailableError: string;
};

function ContactSalesModal({
  open,
  onClose,
  copy,
}: {
  open: boolean;
  onClose: () => void;
  copy: ContactSalesCopy;
}) {
  const { theme } = useSafeTheme();
  const turnstileSiteKey = (
    (import.meta.env as Record<string, string | undefined>).VITE_TURNSTILE_SITE_KEY ?? ""
  ).trim();
  const turnstileRequired = turnstileSiteKey.length > 0;

  const uid = useId();
  const titleId = `${uid}-title`;
  const subtitleId = `${uid}-subtitle`;
  const nameId = `${uid}-name`;
  const emailId = `${uid}-email`;
  const companyId = `${uid}-company`;
  const teamSizeId = `${uid}-team-size`;
  const messageId = `${uid}-message`;

  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const turnstileContainerRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const [contactName, setContactName] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [company, setCompany] = useState("");
  const [teamSize, setTeamSize] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [submittedLeadId, setSubmittedLeadId] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileStatus, setTurnstileStatus] = useState<
    "idle" | "loading" | "ready" | "expired" | "error"
  >("idle");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      !open ||
      !turnstileSiteKey ||
      submitted ||
      typeof window === "undefined" ||
      typeof document === "undefined"
    ) {
      return;
    }

    let cancelled = false;
    setTurnstileToken(null);
    setTurnstileStatus("loading");

    const renderWidget = () => {
      if (cancelled || !mountedRef.current) return;
      const container = turnstileContainerRef.current;
      const api = getTurnstile();
      if (!container || !api || typeof api.render !== "function") {
        setTurnstileStatus("error");
        return;
      }
      if (turnstileWidgetIdRef.current !== null) return;
      try {
        turnstileWidgetIdRef.current = api.render(container, {
          sitekey: turnstileSiteKey,
          action: "contact_sales",
          theme: theme === "dark" ? "dark" : "light",
          callback: (token: string) => {
            if (cancelled || !mountedRef.current) return;
            const trimmed = token.trim();
            setTurnstileToken(trimmed || null);
            setTurnstileStatus(trimmed ? "ready" : "loading");
          },
          "expired-callback": () => {
            if (cancelled || !mountedRef.current) return;
            setTurnstileToken(null);
            setTurnstileStatus("expired");
          },
          "error-callback": () => {
            if (cancelled || !mountedRef.current) return;
            setTurnstileToken(null);
            setTurnstileStatus("error");
          },
        });
      } catch {
        if (!cancelled && mountedRef.current) {
          setTurnstileToken(null);
          setTurnstileStatus("error");
        }
      }
    };

    let attachedScript: HTMLScriptElement | null = null;
    const onScriptLoad = () => {
      renderWidget();
    };
    const onScriptError = () => {
      attachedScript?.remove?.();
      if (!cancelled && mountedRef.current) {
        setTurnstileToken(null);
        setTurnstileStatus("error");
      }
    };

    const existingApi = getTurnstile();
    if (existingApi && typeof existingApi.render === "function") {
      renderWidget();
    } else {
      let script =
        (document.getElementById?.(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null) ?? null;
      if (!script) {
        script = document.createElement("script") as HTMLScriptElement;
        script.id = TURNSTILE_SCRIPT_ID;
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        script.setAttribute?.("id", TURNSTILE_SCRIPT_ID);
        script.setAttribute?.("src", TURNSTILE_SCRIPT_SRC);
        const mountTarget = document.head ?? document.body ?? document.documentElement;
        if (mountTarget && typeof mountTarget.appendChild === "function") {
          mountTarget.appendChild(script);
        }
      }
      attachedScript = script;
      script.addEventListener?.("load", onScriptLoad);
      script.addEventListener?.("error", onScriptError);
    }

    return () => {
      cancelled = true;
      attachedScript?.removeEventListener?.("load", onScriptLoad);
      attachedScript?.removeEventListener?.("error", onScriptError);
      const widgetId = turnstileWidgetIdRef.current;
      turnstileWidgetIdRef.current = null;
      if (widgetId !== null) {
        try {
          getTurnstile()?.remove?.(widgetId);
        } catch {
          // Ignore cleanup errors if the widget script was unloaded.
        }
      }
      if (mountedRef.current) {
        setTurnstileToken(null);
        setTurnstileStatus("idle");
      }
    };
  }, [open, submitted, theme, turnstileSiteKey]);

  const requestClose = useEffectEvent(() => {
    if (inFlightRef.current || submitting) return;
    setError(null);
    setSubmitted(false);
    setSubmittedLeadId(null);
    setTurnstileToken(null);
    setTurnstileStatus("idle");
    onClose();
  });

  useEffect(() => {
    if (!open || typeof window === "undefined" || typeof document === "undefined") return;
    const previous = document.activeElement as HTMLElement | null;
    nameInputRef.current?.focus?.();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault?.();
        requestClose();
        return;
      }
      if (event.key === "Tab") {
        const container = dialogRef.current;
        const nodes = container?.querySelectorAll?.<HTMLElement>(MODAL_FOCUSABLE_SELECTOR);
        if (!nodes || nodes.length === 0) {
          event.preventDefault?.();
          container?.focus?.();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!first || !last) return;
        const active = document.activeElement;
        if (!container?.contains?.(active)) {
          event.preventDefault?.();
          (event.shiftKey ? last : first).focus?.();
        } else if (event.shiftKey && active === first) {
          event.preventDefault?.();
          last.focus?.();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault?.();
          first.focus?.();
        }
      }
    };
    window.addEventListener?.("keydown", onKeyDown);
    return () => {
      window.removeEventListener?.("keydown", onKeyDown);
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const handleClose = () => {
    if (inFlightRef.current || submitting) return;
    setError(null);
    setSubmitted(false);
    setSubmittedLeadId(null);
    setTurnstileToken(null);
    setTurnstileStatus("idle");
    onClose();
  };

  const resetTurnstile = () => {
    if (!turnstileRequired) return;
    setTurnstileToken(null);
    setTurnstileStatus("loading");
    const widgetId = turnstileWidgetIdRef.current;
    if (widgetId !== null) {
      try {
        getTurnstile()?.reset?.(widgetId);
      } catch {
        // Ignore reset errors if the widget script was unloaded.
      }
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlightRef.current || submitting) return;
    if (turnstileRequired && !turnstileToken) return;

    const trimmedName = contactName.trim();
    const trimmedEmail = contactEmail.trim();
    const trimmedCompany = company.trim();
    const trimmedTeamSize = teamSize.trim();
    const trimmedMessage = message.trim();

    if (!trimmedName || !trimmedEmail || !trimmedMessage) {
      setError(copy.validationError);
      return;
    }

    const payload: {
      contact_name: string;
      contact_email: string;
      message: string;
      company?: string;
      team_size?: number;
      turnstile_token?: string;
    } = {
      contact_name: trimmedName,
      contact_email: trimmedEmail,
      message: trimmedMessage,
    };

    if (turnstileRequired && turnstileToken) {
      payload.turnstile_token = turnstileToken;
    }

    if (trimmedCompany) {
      payload.company = trimmedCompany;
    }

    if (trimmedTeamSize) {
      if (!/^\d+$/.test(trimmedTeamSize)) {
        setError(copy.teamSizeError);
        return;
      }
      const parsedSize = Number.parseInt(trimmedTeamSize, 10);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 1 || parsedSize > 100_000) {
        setError(copy.teamSizeError);
        return;
      }
      payload.team_size = parsedSize;
    }

    inFlightRef.current = true;
    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch(`${BRAND_URLS.API_URL}/v1/public/contact-sales`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

      type ContactSalesResponse = {
        ok?: boolean;
        id?: string;
        lead_id?: string;
        error?: { code?: string; message?: string } | string;
      };
      let data: ContactSalesResponse | null = null;
      try {
        data = (await res.json()) as ContactSalesResponse;
      } catch {
        data = null;
      }

      if (!mountedRef.current) return;

      const serverCode =
        typeof data?.error === "object" &&
        data.error !== null &&
        typeof data.error.code === "string"
          ? data.error.code
          : null;
      const serverMessage =
        typeof data?.error === "string"
          ? data.error
          : typeof data?.error?.message === "string"
            ? data.error.message
            : null;

      if (!res.ok) {
        resetTurnstile();
        if (res.status === 429) {
          setError(copy.rateLimitError);
        } else if (res.status === 400 || res.status === 413) {
          setError(serverMessage || copy.validationError);
        } else if (
          res.status === 403 &&
          serverCode === "VERIFICATION_REQUIRED" &&
          !turnstileRequired
        ) {
          setError(copy.verificationUnavailableError);
        } else if (res.status === 403 && serverMessage) {
          setError(serverMessage);
        } else {
          setError(copy.serverError);
        }
        return;
      }

      const leadId =
        typeof data?.lead_id === "string"
          ? data.lead_id
          : typeof data?.id === "string"
            ? data.id
            : null;
      setSubmittedLeadId(leadId);
      setSubmitted(true);
      setContactName("");
      setContactEmail("");
      setCompany("");
      setTeamSize("");
      setMessage("");
    } catch {
      if (mountedRef.current) {
        resetTurnstile();
        setError(copy.networkError);
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const labelCls = "block text-[12.5px] font-medium text-[var(--k-text-secondary)]";
  const inputCls =
    "mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[14px] text-[var(--k-text)] placeholder:text-[var(--k-text-muted)] transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--k-focus-ring)] disabled:opacity-60";
  const submitDisabled = submitting || (turnstileRequired && !turnstileToken);

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={subtitleId}
      aria-busy={submitting || undefined}
      data-testid="contact-sales-modal"
      className="fixed inset-0 z-[80] flex items-center justify-center p-4"
    >
      <div
        aria-hidden="true"
        data-testid="contact-sales-backdrop"
        onClick={handleClose}
        className="fixed inset-0 bg-[var(--k-backdrop)] backdrop-blur-xs"
      />
      <div className="relative z-10 max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-modal)]">
        <div className="flex items-start justify-between gap-4 border-b border-[var(--k-border-subtle)] pb-4">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
            >
              {copy.modalTitle}
            </h2>
            <p
              id={subtitleId}
              className="mt-1 text-[13px] leading-relaxed text-[var(--k-text-muted)]"
            >
              {copy.modalSubtitle}
            </p>
          </div>
          <button
            type="button"
            data-testid="contact-sales-close"
            aria-label={copy.close}
            disabled={submitting}
            onClick={handleClose}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-transparent text-[var(--k-text-muted)] transition-colors hover:border-[var(--k-border)] hover:bg-[var(--k-bg-elevated)] hover:text-[var(--k-text)] focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)] disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {submitted ? (
          <div className="mt-5 space-y-5">
            <div
              role="status"
              data-testid="contact-sales-success"
              className="flex items-start gap-3 rounded-2xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] p-4 text-[var(--k-success)]"
            >
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-[14px] font-semibold">{copy.successTitle}</p>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                  {copy.successBody}
                </p>
                {submittedLeadId && (
                  <p className="mt-2 font-mono text-[11.5px] break-all text-[var(--k-text-muted)]">
                    {copy.referenceLabel}: {submittedLeadId}
                  </p>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="contact-sales-done"
                onClick={handleClose}
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
              >
                {copy.done}
              </button>
            </div>
          </div>
        ) : (
          <form
            data-testid="contact-sales-form"
            onSubmit={(e) => void handleSubmit(e)}
            className="mt-5 space-y-4"
          >
            {error && (
              <div
                role="alert"
                data-testid="contact-sales-error"
                className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-3 text-[13px] text-[var(--k-danger)]"
              >
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="min-w-0">
                <label htmlFor={nameId} className={labelCls}>
                  {copy.nameLabel}
                </label>
                <input
                  ref={nameInputRef}
                  id={nameId}
                  name="contact_name"
                  data-testid="contact-sales-name"
                  type="text"
                  required
                  maxLength={120}
                  autoComplete="name"
                  disabled={submitting}
                  value={contactName}
                  onChange={(e) => setContactName(e.target.value)}
                  placeholder={copy.namePlaceholder}
                  className={inputCls}
                />
              </div>
              <div className="min-w-0">
                <label htmlFor={emailId} className={labelCls}>
                  {copy.emailLabel}
                </label>
                <input
                  id={emailId}
                  name="contact_email"
                  data-testid="contact-sales-email"
                  type="email"
                  required
                  maxLength={254}
                  autoComplete="email"
                  disabled={submitting}
                  value={contactEmail}
                  onChange={(e) => setContactEmail(e.target.value)}
                  placeholder="you@company.example"
                  className={inputCls}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="min-w-0">
                <label htmlFor={companyId} className={labelCls}>
                  {copy.companyLabel}{" "}
                  <span className="font-normal text-[var(--k-text-muted)]">({copy.optional})</span>
                </label>
                <input
                  id={companyId}
                  name="company"
                  data-testid="contact-sales-company"
                  type="text"
                  maxLength={120}
                  autoComplete="organization"
                  disabled={submitting}
                  value={company}
                  onChange={(e) => setCompany(e.target.value)}
                  placeholder={copy.companyPlaceholder}
                  className={inputCls}
                />
              </div>
              <div className="min-w-0">
                <label htmlFor={teamSizeId} className={labelCls}>
                  {copy.teamSizeLabel}{" "}
                  <span className="font-normal text-[var(--k-text-muted)]">({copy.optional})</span>
                </label>
                <input
                  id={teamSizeId}
                  name="team_size"
                  data-testid="contact-sales-team-size"
                  type="number"
                  min={1}
                  max={100000}
                  step={1}
                  inputMode="numeric"
                  disabled={submitting}
                  value={teamSize}
                  onChange={(e) => setTeamSize(e.target.value)}
                  placeholder="50"
                  className={inputCls}
                />
              </div>
            </div>

            <div className="min-w-0">
              <label htmlFor={messageId} className={labelCls}>
                {copy.messageLabel}
              </label>
              <textarea
                id={messageId}
                name="message"
                data-testid="contact-sales-message"
                required
                rows={4}
                maxLength={2000}
                disabled={submitting}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={copy.messagePlaceholder}
                className={`${inputCls} min-h-[112px] resize-y`}
              />
            </div>

            {turnstileRequired && (
              <div className="space-y-1.5" data-testid="contact-sales-turnstile-wrap">
                <div
                  ref={turnstileContainerRef}
                  data-testid="contact-sales-turnstile"
                  className="min-h-[65px]"
                />
                {turnstileStatus !== "ready" && (
                  <p
                    role="status"
                    data-testid="contact-sales-turnstile-status"
                    className={`text-[12px] ${
                      turnstileStatus === "error" || turnstileStatus === "expired"
                        ? "text-[var(--k-danger)]"
                        : "text-[var(--k-text-muted)]"
                    }`}
                  >
                    {turnstileStatus === "expired"
                      ? copy.verificationExpired
                      : turnstileStatus === "error"
                        ? copy.verificationError
                        : copy.verificationPending}
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                data-testid="contact-sales-cancel"
                disabled={submitting}
                onClick={handleClose}
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-surface)] disabled:opacity-50"
              >
                {copy.cancel}
              </button>
              <button
                type="submit"
                data-testid="contact-sales-submit"
                disabled={submitDisabled}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                <span>{submitting ? copy.submitting : copy.submit}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/* ---------- /pricing ---------- */

export function PricingPage() {
  const { locale, t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [yearly, setYearly] = useState(true);
  const [salesOpen, setSalesOpen] = useState(false);

  useEffect(() => {
    const refParam = new URLSearchParams(location.search).get("ref");
    if (refParam) rememberReferralCode(refParam);
  }, [location.search]);

  const signupOpen = isSignupEnabled();
  const rawRef = new URLSearchParams(location.search).get("ref")?.trim() ?? "";
  const activeRef = (REF_CODE_RE.test(rawRef) ? rawRef : null) ?? readReferralCode();
  const pricingAuthHref = (plan?: string) => {
    const qs = new URLSearchParams();
    if (plan) qs.set("plan", plan);
    if (activeRef) qs.set("ref", activeRef);
    const query = qs.toString();
    return `${CONSOLE_URL}/${signupOpen ? "signup" : "login"}${query ? `?${query}` : ""}`;
  };

  const freePlan = PLANS.free;
  const proPlan = PLANS.pro;
  const teamPlan = PLANS.team;
  const fmtCount = (n: number) => n.toLocaleString("en-US");

  const go = (to: string) => navigateWithTransition(navigate, to);

  const copy =
    locale === "vi"
      ? {
          heroSubtitle: `Gói dành cho cả trợ lý cá nhân và agent lập trình. Mọi gói trả phí đều có ${PRICING_NUMBERS.trialDays} ngày dùng thử miễn phí và hoàn tiền 100% trong ${PRICING_NUMBERS.refundDays} ngày qua Dodo Payments.`,
          planDesc: {
            free: "Dành cho cá nhân trải nghiệm phòng đầu tiên với trợ lý cá nhân hoặc agent lập trình.",
            pro: "Dành cho người dùng chạy nhiều trợ lý cá nhân và agent lập trình mỗi ngày.",
            team: "Dành cho đội ngũ cần phân quyền, phê duyệt và nhật ký kiểm toán.",
          },
          trialNote: `Dùng thử ${PRICING_NUMBERS.trialDays} ngày | Hủy bất cứ lúc nào`,
          noCard: "Không cần thẻ tín dụng",
          recommended: "Phổ biến",
          governance: "Quản trị",
          included: "Có sẵn",
          notIncluded: "Không bao gồm",
          alwaysFree: "Miễn phí mãi mãi",
          unlimited: "Không giới hạn",
          singleOwner: "Chủ sở hữu đơn",
          multiSeatRbac: "RBAC nhiều seat",
          matrixEyebrow: "BẢNG SO SÁNH",
          matrixTitle: "So sánh hạn mức & quản trị theo gói",
          matrixAria: "Bảng so sánh gói dịch vụ",
          capabilityCol: "Tính năng",
          singleSeat: (n: number) => `${fmtCount(n)} seat`,
          teamSeats: (min: number, max: number) =>
            `Tối thiểu ${fmtCount(min)} seat (tối đa ${fmtCount(max)})`,
          minSeatsShort: (min: number) => `Tối thiểu ${fmtCount(min)} seat`,
          days: (n: number) => `${fmtCount(n)} ngày`,
          includedDays: (n: number) => `Có sẵn (${fmtCount(n)} ngày)`,
          perSeat: (val: string) => `${val} / seat`,
          perMonth: (val: string) => `${val} / tháng`,
          perSeatMonth: (val: string) => `${val} / seat / tháng`,
          labels: {
            seats: "Số seat",
            workspaces: "Workspace mỗi người dùng",
            rooms: "Phòng hoạt động",
            agents: "Agent MCP hoạt động",
            repos: "Kho mã liên kết",
            history: "Lưu trữ lịch sử",
            toolCalls: "Lượt gọi công cụ MCP",
            storage: "Dung lượng lưu trữ",
            byokRuns: "Lượt chạy BYOK",
            starterTurns: "Lượt starter agent",
            roomMemory: "Bộ nhớ phòng",
            approveMerge: "GitHub Approve & Merge (khoá SHA)",
            auditLog: "Audit log bất biến",
            emailToRoom: "Địa chỉ email-to-room",
            packs: "Gói domain (packs)",
            integrations: "Tích hợp",
            rbac: "Phân quyền theo vai trò & cổng duyệt",
            trialRefund: `Dùng thử ${PRICING_NUMBERS.trialDays} ngày & hoàn tiền 100% trong ${PRICING_NUMBERS.refundDays} ngày`,
          },
          trust: {
            byokTitle: "BYOK | Không cộng thêm phí token",
            byokBody:
              "Kết nối trực tiếp trợ lý cá nhân (Meta Muse, Manus Cue, Hark, Grok Bot) và agent lập trình (Claude Code, Codex, Gemini CLI, Cursor) của bạn.",
            trialTitle: `Dùng thử ${PRICING_NUMBERS.trialDays} ngày miễn phí`,
            trialBody:
              "Đánh giá cơ chế quản trị phòng Pro và Team trên quy trình thực tế trước kỳ thanh toán đầu tiên.",
            refundTitle: `Hoàn tiền 100% trong ${PRICING_NUMBERS.refundDays} ngày`,
            refundBody: `Đổi ý sau khi nâng cấp? Yêu cầu hoàn tiền toàn bộ trong vòng ${PRICING_NUMBERS.refundDays} ngày kể từ lần thanh toán đầu tiên.`,
            refundLink: "Xem chính sách hoàn tiền",
            dodoTitle: "Dodo Payments MoR",
            dodoBody: `Thanh toán toàn cầu bằng ${proPlan.currency}, tuân thủ thuế và hoá đơn tự động do Dodo Payments xử lý.`,
          },
          enterprise: {
            heading: "Cần gói Enterprise?",
            body: "Số lượng seat tùy chỉnh (200+), đánh giá bảo mật, SSO/SCIM và xuất hóa đơn theo năm.",
            cta: "Liên hệ kinh doanh",
            modalTitle: "Liên hệ đội ngũ kinh doanh",
            modalSubtitle:
              "Chia sẻ nhu cầu về đội ngũ và bảo mật của bạn để chúng tôi phản hồi phương án phù hợp.",
            close: "Đóng hộp thoại",
            cancel: "Hủy",
            optional: "tùy chọn",
            nameLabel: "Họ và tên",
            namePlaceholder: "Nguyễn Minh Anh",
            emailLabel: "Email công việc",
            companyLabel: "Công ty",
            companyPlaceholder: "Công ty của bạn",
            teamSizeLabel: "Quy mô nhóm",
            messageLabel: "Nội dung",
            messagePlaceholder: "Số lượng seat dự kiến, yêu cầu SSO/SCIM, bảo mật hoặc hóa đơn...",
            submit: "Gửi yêu cầu",
            submitting: "Đang gửi…",
            successTitle: "Đã nhận yêu cầu của bạn",
            successBody:
              "Cảm ơn bạn đã liên hệ. Đội ngũ kinh doanh sẽ phản hồi qua email sớm nhất.",
            referenceLabel: "Mã tham chiếu",
            done: "Đóng",
            validationError: "Vui lòng điền đầy đủ họ tên, email công việc hợp lệ và nội dung.",
            teamSizeError: "Quy mô nhóm phải là số nguyên dương (1–100.000).",
            rateLimitError: "Bạn đã gửi quá nhiều yêu cầu. Vui lòng thử lại sau.",
            serverError: "Không thể gửi yêu cầu lúc này. Vui lòng thử lại sau.",
            networkError: "Lỗi kết nối mạng. Vui lòng kiểm tra kết nối và thử lại.",
            verificationPending: "Vui lòng hoàn tất bước xác minh để bật nút gửi.",
            verificationExpired: "Xác minh đã hết hạn. Vui lòng hoàn tất lại.",
            verificationError:
              "Không thể tải tiện ích xác minh. Vui lòng thử lại hoặc liên hệ hỗ trợ.",
            verificationUnavailableError: `Cần xác minh con người nhưng hiện không khả dụng. Vui lòng liên hệ hỗ trợ tại ${SUPPORT_EMAIL}.`,
          } satisfies ContactSalesCopy,
        }
      : locale === "ja"
        ? {
            heroSubtitle: `パーソナルアシスタントにもコーディングエージェントにも対応。すべての有料プランに${PRICING_NUMBERS.trialDays}日間無料トライアルとDodo Payments経由の${PRICING_NUMBERS.refundDays}日間100%返金保証が付きます。`,
            planDesc: {
              free: "パーソナルAIやコーディングエージェントで最初のルームを試す方向け。",
              pro: "複数のアシスタントや開発エージェントを毎日活用する方向け。",
              team: "権限制御・承認フロー・長期監査が必要なチーム向け。",
            },
            trialNote: `${PRICING_NUMBERS.trialDays}日間無料トライアル | いつでも解約可能`,
            noCard: "クレジットカード不要",
            recommended: "おすすめ",
            governance: "ガバナンス",
            included: "対応",
            notIncluded: "対象外",
            alwaysFree: "ずっと無料",
            unlimited: "無制限",
            singleOwner: "単一オーナー",
            multiSeatRbac: "複数シートRBAC",
            matrixEyebrow: "機能比較マトリクス",
            matrixTitle: "プラン上限とガバナンスを比較",
            matrixAria: "料金プラン比較表",
            capabilityCol: "機能・上限",
            singleSeat: (n: number) => `${fmtCount(n)}シート`,
            teamSeats: (min: number, max: number) =>
              `最小${fmtCount(min)}シート（最大${fmtCount(max)}）`,
            minSeatsShort: (min: number) => `最小${fmtCount(min)}シート`,
            days: (n: number) => `${fmtCount(n)}日`,
            includedDays: (n: number) => `対応（${fmtCount(n)}日）`,
            perSeat: (val: string) => `${val} / シート`,
            perMonth: (val: string) => `${val} / 月`,
            perSeatMonth: (val: string) => `${val} / シート / 月`,
            labels: {
              seats: "シート数",
              workspaces: "ユーザーあたりワークスペース",
              rooms: "アクティブルーム",
              agents: "アクティブMCPエージェント",
              repos: "連携リポジトリ",
              history: "履歴保持期間",
              toolCalls: "MCPツール呼び出し",
              storage: "ストレージ",
              byokRuns: "BYOK実行回数",
              starterTurns: "スターターエージェント実行",
              roomMemory: "ルームメモリ",
              approveMerge: "GitHub Approve & Merge（SHA固定）",
              auditLog: "改ざん防止監査ログ",
              emailToRoom: "メール投稿アドレス",
              packs: "ドメインパック",
              integrations: "インテグレーション",
              rbac: "ロールベース権限 & 承認ゲート",
              trialRefund: `${PRICING_NUMBERS.trialDays}日間トライアル & ${PRICING_NUMBERS.refundDays}日間100%返金保証`,
            },
            trust: {
              byokTitle: "BYOK | トークン上乗せなし",
              byokBody:
                "パーソナルアシスタント（Meta Muse、Manus Cue、Hark、Grok Bot）やコーディングエージェント（Claude Code、Codex、Gemini CLI、Cursor）を直接接続できます。",
              trialTitle: `${PRICING_NUMBERS.trialDays}日間無料トライアル`,
              trialBody:
                "初回課金前に実際のワークフローでPro・Teamのルームガバナンスを評価できます。",
              refundTitle: `${PRICING_NUMBERS.refundDays}日間100%返金保証`,
              refundBody: `アップグレード後に方針が変わっても、初回課金から${PRICING_NUMBERS.refundDays}日以内なら全額返金いたします。`,
              refundLink: "返金ポリシーを読む",
              dodoTitle: "Dodo Payments MoR",
              dodoBody: `Dodo Paymentsによるグローバル${proPlan.currency}決済、税務対応、請求書自動発行を提供します。`,
            },
            enterprise: {
              heading: "Enterpriseプランが必要ですか？",
              body: "200席超のカスタム契約、セキュリティ審査、SSO/SCIM、年間請求書払いに対応します。",
              cta: "営業に問い合わせる",
              modalTitle: "営業担当へのお問い合わせ",
              modalSubtitle:
                "チームの規模やセキュリティ要件をお知らせください。担当者よりご連絡いたします。",
              close: "ダイアログを閉じる",
              cancel: "キャンセル",
              optional: "任意",
              nameLabel: "氏名",
              namePlaceholder: "山田 太郎",
              emailLabel: "仕事用メールアドレス",
              companyLabel: "会社名",
              companyPlaceholder: "株式会社サンプル",
              teamSizeLabel: "チーム規模",
              messageLabel: "お問い合わせ内容",
              messagePlaceholder:
                "想定シート数、SSO/SCIM、セキュリティ審査、請求書払いのご要望など",
              submit: "送信する",
              submitting: "送信中…",
              successTitle: "お問い合わせを受け付けました",
              successBody:
                "ご連絡ありがとうございます。営業担当よりメールにて順次ご返信いたします。",
              referenceLabel: "受付番号",
              done: "閉じる",
              validationError:
                "氏名、有効な仕事用メールアドレス、お問い合わせ内容を入力してください。",
              teamSizeError: "チーム規模は1〜100,000の正の整数で入力してください。",
              rateLimitError: "送信回数が上限に達しました。しばらくしてから再度お試しください。",
              serverError: "現在送信できません。しばらくしてから再度お試しください。",
              networkError: "ネットワークエラーが発生しました。接続を確認して再度お試しください。",
              verificationPending: "送信を有効にするには認証を完了してください。",
              verificationExpired: "認証の有効期限が切れました。もう一度お試しください。",
              verificationError:
                "認証ウィジェットを読み込めませんでした。再試行するかサポートにお問い合わせください。",
              verificationUnavailableError: `人間による認証が必要ですが、現在利用できません。サポート（${SUPPORT_EMAIL}）までお問い合わせください。`,
            } satisfies ContactSalesCopy,
          }
        : {
            heroSubtitle: `Plans for personal assistants and coding agents alike. Every paid plan includes a ${PRICING_NUMBERS.trialDays}-day free trial and a 100% ${PRICING_NUMBERS.refundDays}-day refund guarantee via Dodo Payments.`,
            planDesc: {
              free: "For individuals setting up their first room with personal assistants or coding agents.",
              pro: "For power users running multiple personal assistants and coding agents every day.",
              team: "For teams requiring shared roles, approvals, and governance across every room.",
            },
            trialNote: `${PRICING_NUMBERS.trialDays}-day free trial | Cancel anytime`,
            noCard: "No credit card required",
            recommended: "Recommended",
            governance: "Governance",
            included: "Included",
            notIncluded: "Not included",
            alwaysFree: "Always free",
            unlimited: "Unlimited",
            singleOwner: "Single owner",
            multiSeatRbac: "Multi-seat RBAC",
            matrixEyebrow: "CAPABILITY MATRIX",
            matrixTitle: "Compare plan limits & governance",
            matrixAria: "Pricing comparison matrix",
            capabilityCol: "Capability",
            singleSeat: (n: number) => `${fmtCount(n)} seat`,
            teamSeats: (min: number, max: number) =>
              `Min ${fmtCount(min)} seats (up to ${fmtCount(max)})`,
            minSeatsShort: (min: number) => `Min ${fmtCount(min)} seats`,
            days: (n: number) => `${fmtCount(n)} days`,
            includedDays: (n: number) => `Included (${fmtCount(n)} days)`,
            perSeat: (val: string) => `${val} / seat`,
            perMonth: (val: string) => `${val} / mo`,
            perSeatMonth: (val: string) => `${val} / seat / mo`,
            labels: {
              seats: "Seats",
              workspaces: "Workspaces per user",
              rooms: "Active rooms",
              agents: "Active MCP agents",
              repos: "Connected repositories",
              history: "History retention",
              toolCalls: "MCP tool calls",
              storage: "Storage",
              byokRuns: "BYOK runs",
              starterTurns: "Starter agent turns",
              roomMemory: "Room memory",
              approveMerge: "GitHub Approve & Merge (SHA-pinned)",
              auditLog: "Immutable audit log",
              emailToRoom: "Email-to-room addresses",
              packs: "Domain packs",
              integrations: "Integrations",
              rbac: "Role-based access & approval gates",
              trialRefund: `${PRICING_NUMBERS.trialDays}-day trial & 100% ${PRICING_NUMBERS.refundDays}-day refund`,
            },
            trust: {
              byokTitle: "BYOK | Zero token markup",
              byokBody:
                "Connect your personal assistants (Meta Muse, Manus Cue, Hark, Grok Bot) and coding agents (Claude Code, Codex, Gemini CLI, Cursor) directly.",
              trialTitle: `${PRICING_NUMBERS.trialDays}-day free trial`,
              trialBody:
                "Evaluate Pro and Team room governance across real workflows before your first billing cycle.",
              refundTitle: `100% ${PRICING_NUMBERS.refundDays}-day refund`,
              refundBody: `Changed your mind after upgrading? Request a full refund within ${PRICING_NUMBERS.refundDays} days of first payment.`,
              refundLink: "Read refund policy",
              dodoTitle: "Dodo Payments MoR",
              dodoBody: `Global ${proPlan.currency} checkout, tax compliance, and automated invoices handled by Dodo Payments.`,
            },
            enterprise: {
              heading: "Need Enterprise?",
              body: "Custom seat volume (200+), security reviews, SSO/SCIM, and annual invoicing.",
              cta: "Contact sales",
              modalTitle: "Contact sales",
              modalSubtitle:
                "Tell us about your team and security requirements and we will follow up by email.",
              close: "Close dialog",
              cancel: "Cancel",
              optional: "optional",
              nameLabel: "Full name",
              namePlaceholder: "Alex Rivera",
              emailLabel: "Work email",
              companyLabel: "Company",
              companyPlaceholder: "Acme Corp",
              teamSizeLabel: "Team size",
              messageLabel: "Message",
              messagePlaceholder:
                "Expected seat count, SSO/SCIM, security review, or invoicing needs...",
              submit: "Send inquiry",
              submitting: "Sending…",
              successTitle: "Inquiry received",
              successBody:
                "Thanks for reaching out. Our sales team will follow up by email shortly.",
              referenceLabel: "Reference",
              done: "Close",
              validationError: "Please enter your full name, a valid work email, and a message.",
              teamSizeError: "Team size must be a whole number between 1 and 100,000.",
              rateLimitError: "Too many submissions. Please wait a bit and try again.",
              serverError: "Unable to send your inquiry right now. Please try again shortly.",
              networkError: "Network error. Check your connection and try again.",
              verificationPending: "Complete the human verification check to enable sending.",
              verificationExpired: "Verification expired. Please complete the check again.",
              verificationError:
                "Verification widget could not be loaded. Please try again or contact support.",
              verificationUnavailableError: `Human verification is required and currently unavailable. Please contact support at ${SUPPORT_EMAIL}.`,
            } satisfies ContactSalesCopy,
          };

  const countOrUnlimited = (value: number | null) =>
    value === null ? copy.unlimited : fmtCount(value);
  const boolCell = (enabled: boolean): CompareCell => ({
    label: enabled ? copy.included : copy.notIncluded,
    included: enabled,
  });

  const rows: CompareRow[] = [
    {
      key: "seats",
      label: copy.labels.seats,
      free: { label: copy.singleSeat(freePlan.minSeats) },
      pro: { label: copy.singleSeat(proPlan.minSeats) },
      team: { label: copy.teamSeats(teamPlan.minSeats, teamPlan.maxSeats) },
    },
    {
      key: "workspaces",
      label: copy.labels.workspaces,
      free: { label: fmtCount(freePlan.maxWorkspacesPerUser) },
      pro: { label: fmtCount(proPlan.maxWorkspacesPerUser) },
      team: { label: fmtCount(teamPlan.maxWorkspacesPerUser) },
    },
    {
      key: "rooms",
      label: copy.labels.rooms,
      free: { label: fmtCount(freePlan.maxActiveRooms) },
      pro: { label: fmtCount(proPlan.maxActiveRooms) },
      team: {
        label: teamPlan.perSeat.maxActiveRooms
          ? copy.perSeat(fmtCount(teamPlan.maxActiveRooms))
          : fmtCount(teamPlan.maxActiveRooms),
      },
    },
    {
      key: "agents",
      label: copy.labels.agents,
      free: { label: fmtCount(freePlan.maxActiveAgents) },
      pro: { label: fmtCount(proPlan.maxActiveAgents) },
      team: {
        label: teamPlan.perSeat.maxActiveAgents
          ? copy.perSeat(fmtCount(teamPlan.maxActiveAgents))
          : fmtCount(teamPlan.maxActiveAgents),
      },
    },
    {
      key: "repos",
      label: copy.labels.repos,
      free: { label: countOrUnlimited(freePlan.maxRepos) },
      pro: { label: countOrUnlimited(proPlan.maxRepos) },
      team: { label: countOrUnlimited(teamPlan.maxRepos) },
    },
    {
      key: "history",
      label: copy.labels.history,
      free: { label: copy.days(freePlan.historyDays) },
      pro: { label: copy.days(proPlan.historyDays) },
      team: { label: copy.days(teamPlan.historyDays) },
    },
    {
      key: "tool_calls",
      label: copy.labels.toolCalls,
      free: { label: copy.perMonth(fmtCount(freePlan.maxToolCallsPerMonth)) },
      pro: { label: copy.perMonth(fmtCount(proPlan.maxToolCallsPerMonth)) },
      team: {
        label: teamPlan.perSeat.maxToolCallsPerMonth
          ? copy.perSeatMonth(fmtCount(teamPlan.maxToolCallsPerMonth))
          : copy.perMonth(fmtCount(teamPlan.maxToolCallsPerMonth)),
      },
    },
    {
      key: "storage",
      label: copy.labels.storage,
      free: { label: formatStorageBytes(freePlan.maxStorageBytes) },
      pro: { label: formatStorageBytes(proPlan.maxStorageBytes) },
      team: {
        label: teamPlan.perSeat.maxStorageBytes
          ? copy.perSeat(formatStorageBytes(teamPlan.maxStorageBytes))
          : formatStorageBytes(teamPlan.maxStorageBytes),
      },
    },
    {
      key: "byok_runs",
      label: copy.labels.byokRuns,
      free: { label: copy.perMonth(fmtCount(freePlan.maxByokRunsPerMonth)) },
      pro: { label: copy.perMonth(fmtCount(proPlan.maxByokRunsPerMonth)) },
      team: {
        label: teamPlan.perSeat.maxByokRunsPerMonth
          ? copy.perSeatMonth(fmtCount(teamPlan.maxByokRunsPerMonth))
          : copy.perMonth(fmtCount(teamPlan.maxByokRunsPerMonth)),
      },
    },
    {
      key: "starter_turns",
      label: copy.labels.starterTurns,
      free: { label: copy.perMonth(fmtCount(freePlan.maxStarterAgentTurnsPerMonth)) },
      pro: { label: copy.perMonth(fmtCount(proPlan.maxStarterAgentTurnsPerMonth)) },
      team: {
        label: teamPlan.perSeat.maxStarterAgentTurnsPerMonth
          ? copy.perSeatMonth(fmtCount(teamPlan.maxStarterAgentTurnsPerMonth))
          : copy.perMonth(fmtCount(teamPlan.maxStarterAgentTurnsPerMonth)),
      },
    },
    {
      key: "room_memory",
      label: copy.labels.roomMemory,
      free: boolCell(freePlan.features.roomMemory),
      pro: boolCell(proPlan.features.roomMemory),
      team: boolCell(teamPlan.features.roomMemory),
    },
    {
      key: "approve_merge",
      label: copy.labels.approveMerge,
      free: boolCell(freePlan.features.approveMerge),
      pro: boolCell(proPlan.features.approveMerge),
      team: boolCell(teamPlan.features.approveMerge),
    },
    {
      key: "audit_log",
      label: copy.labels.auditLog,
      free: freePlan.features.auditLog
        ? { label: copy.includedDays(freePlan.historyDays), included: true }
        : { label: copy.notIncluded, included: false },
      pro: proPlan.features.auditLog
        ? { label: copy.includedDays(proPlan.historyDays), included: true }
        : { label: copy.notIncluded, included: false },
      team: teamPlan.features.auditLog
        ? { label: copy.includedDays(teamPlan.historyDays), included: true }
        : { label: copy.notIncluded, included: false },
    },
    {
      key: "email_to_room",
      label: copy.labels.emailToRoom,
      free: { label: fmtCount(freePlan.features.emailToRoomAddresses) },
      pro: { label: fmtCount(proPlan.features.emailToRoomAddresses) },
      team: {
        label: teamPlan.perSeat.emailToRoomAddresses
          ? copy.perSeat(fmtCount(teamPlan.features.emailToRoomAddresses))
          : fmtCount(teamPlan.features.emailToRoomAddresses),
      },
    },
    {
      key: "packs",
      label: copy.labels.packs,
      free: { label: countOrUnlimited(freePlan.features.packs) },
      pro: { label: countOrUnlimited(proPlan.features.packs) },
      team: { label: countOrUnlimited(teamPlan.features.packs) },
    },
    {
      key: "integrations",
      label: copy.labels.integrations,
      free: { label: countOrUnlimited(freePlan.features.integrations) },
      pro: { label: countOrUnlimited(proPlan.features.integrations) },
      team: { label: countOrUnlimited(teamPlan.features.integrations) },
    },
    {
      key: "rbac",
      label: copy.labels.rbac,
      free: { label: freePlan.features.roles ? copy.multiSeatRbac : copy.singleOwner },
      pro: { label: proPlan.features.roles ? copy.multiSeatRbac : copy.singleOwner },
      team: { label: teamPlan.features.roles ? copy.multiSeatRbac : copy.singleOwner },
    },
    {
      key: "trial_refund",
      label: copy.labels.trialRefund,
      free: {
        label: freePlan.trialDays > 0 ? copy.included : copy.alwaysFree,
        included: freePlan.trialDays > 0,
      },
      pro: boolCell(proPlan.trialDays > 0 && proPlan.refundDays > 0),
      team: boolCell(teamPlan.trialDays > 0 && teamPlan.refundDays > 0),
    },
  ];

  const cards = [
    {
      key: "free",
      Icon: ConvergenceRoomIcon,
      name: t.pricing.plans.free.name,
      desc: copy.planDesc.free,
      price: formatUsd(yearly ? freePlan.yearlyPriceUsd : freePlan.monthlyPriceUsd),
      unit: t.pricing.perMonth,
      billingNote: copy.noCard,
      cta: signupOpen ? t.pricing.startFree : t.nav.signIn,
      href: pricingAuthHref(),
      features: t.pricing.plans.free.features,
      featured: false,
      badge: null as string | null,
    },
    {
      key: "pro",
      Icon: OrchestratorNodeIcon,
      name: t.pricing.plans.pro.name,
      desc: copy.planDesc.pro,
      price: formatUsd(yearly ? PRICING_NUMBERS.proYearlyUsd : PRICING_NUMBERS.proMonthlyUsd),
      unit: yearly ? t.pricing.perYear : t.pricing.perMonth,
      billingNote: copy.trialNote,
      cta: signupOpen ? t.pricing.startTrial : t.nav.signIn,
      href: pricingAuthHref(yearly ? "pro_yearly" : "pro_monthly"),
      features: t.pricing.plans.pro.features,
      featured: true,
      badge: copy.recommended,
    },
    {
      key: "team",
      Icon: ZeroTrustHitlIcon,
      name: t.pricing.plans.team.name,
      desc: copy.planDesc.team,
      price: formatUsd(yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd),
      unit: yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth,
      billingNote: `${copy.trialNote} | ${copy.minSeatsShort(teamPlan.minSeats)}`,
      cta: signupOpen ? t.pricing.startTrial : t.nav.signIn,
      href: pricingAuthHref(yearly ? "team_yearly" : "team_monthly"),
      features: t.pricing.plans.team.features,
      featured: false,
      badge: copy.governance,
    },
  ];

  const trustPillars = [
    {
      Icon: FinOpsBreakerIcon,
      title: copy.trust.byokTitle,
      body: copy.trust.byokBody,
    },
    {
      Icon: SequenceStreamIcon,
      title: copy.trust.trialTitle,
      body: copy.trust.trialBody,
    },
    {
      Icon: ZeroTrustHitlIcon,
      title: copy.trust.refundTitle,
      body: copy.trust.refundBody,
      to: "/refund",
      linkLabel: copy.trust.refundLink,
    },
    {
      Icon: MerkleAuditIcon,
      title: copy.trust.dodoTitle,
      body: copy.trust.dodoBody,
    },
  ];

  return (
    <div className="overflow-x-clip">
      {/* Compact Optical Grid Header Band */}
      <section data-testid="pricing-hero" className="k-optical-band">
        <div className="mx-auto max-w-[1200px] px-4 pt-6 pb-5 text-center sm:px-6 lg:pt-8 lg:pb-6">
          <div className="k-eyebrow-row justify-center">
            <ConvergenceRoomIcon size={13} />
            <span>{t.pricing.eyebrow}</span>
          </div>
          <h1
            lang={locale}
            data-testid="pricing-hero-heading"
            className={`mx-auto mt-2 max-w-3xl text-[28px] leading-[1.12] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[36px] ${
              locale === "ja" ? "k-ja-phrase [word-break:auto-phrase]" : ""
            }`}
          >
            {t.pricing.title}
          </h1>
          <p className="mx-auto mt-2 max-w-2xl text-[14px] leading-snug text-[var(--k-text-secondary)] sm:text-[15px]">
            {copy.heroSubtitle}
          </p>

          {/* Monthly / Yearly Segmented Pill */}
          <div className="mt-4 inline-flex max-w-full flex-wrap items-center justify-center gap-1 rounded-full border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1 shadow-[var(--k-shadow-xs)]">
            <button
              type="button"
              aria-pressed={!yearly}
              onClick={() => setYearly(false)}
              className={`k-btn-compact min-h-[36px] rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors sm:px-5 ${
                !yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              {t.pricing.monthly}
            </button>
            <button
              type="button"
              aria-pressed={yearly}
              onClick={() => setYearly(true)}
              className={`k-btn-compact inline-flex min-h-[36px] items-center gap-2 rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors sm:px-5 ${
                yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              <span>{t.pricing.yearly}</span>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold ${
                  yearly
                    ? "bg-[var(--k-accent-hover)] text-[var(--k-accent-fg)]"
                    : "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                }`}
              >
                {t.pricing.saveBadge}
              </span>
            </button>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1200px] px-4 py-6 sm:px-6 lg:py-8">
        {/* 3 Specular Pricing Cards */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3 lg:items-stretch">
          {cards.map((card) => {
            const PlanIcon = card.Icon;
            return (
              <div
                key={card.key}
                data-testid={`pricing-card-${card.key}`}
                className={`flex min-w-0 flex-col rounded-[20px] p-5 ${
                  card.featured ? "k-specular-featured" : "k-specular-card"
                }`}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                        card.featured
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
                      }`}
                    >
                      <PlanIcon size={17} />
                    </span>
                    <h2 className="text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                      {card.name}
                    </h2>
                  </div>
                  {card.badge && (
                    <Badge tone={card.featured ? "accent" : "violet"}>{card.badge}</Badge>
                  )}
                </div>

                <p className="mt-2 text-[13px] leading-snug text-[var(--k-text-muted)]">
                  {card.desc}
                </p>

                <div className="mt-4 border-y border-[var(--k-border-subtle)] py-3.5">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-mono text-[38px] leading-none font-semibold tracking-[-0.04em] text-[var(--k-text)] tabular-nums">
                      {card.price}
                    </span>
                    <span className="text-[12.5px] font-medium text-[var(--k-text-muted)]">
                      {card.unit}
                    </span>
                  </div>
                  <div className="mt-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                    {card.billingNote}
                  </div>
                </div>

                <ul className="mt-4 flex-1 space-y-2 text-[13px] text-[var(--k-text-secondary)]">
                  {card.features.map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 inline-flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full ${
                          card.featured
                            ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                            : "bg-[var(--k-bg-elevated)] text-[var(--k-accent)]"
                        }`}
                      >
                        <Check className="h-3 w-3" />
                      </span>
                      <span className="min-w-0 leading-snug">{f.replaceAll(" · ", " | ")}</span>
                    </li>
                  ))}
                </ul>

                <button
                  type="button"
                  onClick={() => go(card.href)}
                  className={`mt-5 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-[13.5px] font-semibold transition-colors ${
                    card.featured
                      ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
                      : "border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] hover:border-[var(--k-accent)] hover:bg-[var(--k-surface)]"
                  }`}
                >
                  <span>{card.cta}</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Compact Enterprise Contact Sales Strip */}
        <div
          data-testid="pricing-enterprise-strip"
          className="k-specular-card mt-6 flex flex-col items-start justify-between gap-4 rounded-[20px] px-6 py-4 sm:flex-row sm:items-center"
        >
          <div className="flex min-w-0 items-start gap-3 sm:items-center">
            <span
              aria-hidden="true"
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]"
            >
              <Mail className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p className="text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
                {copy.enterprise.heading}
              </p>
              <p className="mt-0.5 text-[13px] leading-snug text-[var(--k-text-secondary)]">
                {copy.enterprise.body}
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="pricing-contact-sales-btn"
            onClick={() => setSalesOpen(true)}
            className="inline-flex min-h-[44px] w-full shrink-0 items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-surface)] sm:w-auto"
          >
            <span>{copy.enterprise.cta}</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Comparison Matrix Header */}
        <div className="mt-16 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="font-mono text-[11.5px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
              {copy.matrixEyebrow}
            </div>
            <h2 className="mt-1.5 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)] sm:text-[28px]">
              {copy.matrixTitle}
            </h2>
          </div>
          <p className="text-[13.5px] text-[var(--k-text-muted)]">{t.pricing.dodoNote}</p>
        </div>

        {/* Comparison Matrix: stacked rows on phones, specular matrix from sm up */}
        <div className="mt-6 space-y-3 sm:hidden" data-testid="pricing-compare-stacked">
          {rows.map((row) => (
            <div
              key={row.key}
              data-testid={`pricing-mobile-row-${row.key}`}
              className="k-specular-card rounded-2xl p-4"
            >
              <div className="text-[14px] font-semibold text-[var(--k-text)]">{row.label}</div>
              <dl className="mt-3 grid grid-cols-3 gap-2 text-[12.5px]">
                <div className="rounded-xl bg-[var(--k-bg-elevated)] p-2.5">
                  <dt className="font-mono text-[11px] font-semibold text-[var(--k-text-secondary)]">
                    {t.pricing.plans.free.name}
                  </dt>
                  <dd className="mt-1 text-[var(--k-text-muted)]">{row.free.label}</dd>
                </div>
                <div className="rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-2.5">
                  <dt className="font-mono text-[11px] font-semibold text-[var(--k-accent)]">
                    {t.pricing.plans.pro.name}
                  </dt>
                  <dd className="mt-1 font-medium text-[var(--k-text)]">{row.pro.label}</dd>
                </div>
                <div className="rounded-xl bg-[var(--k-violet-soft)] p-2.5">
                  <dt className="font-mono text-[11px] font-semibold text-[var(--k-violet)]">
                    {t.pricing.plans.team.name}
                  </dt>
                  <dd className="mt-1 font-medium text-[var(--k-text)]">{row.team.label}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>

        <div className="k-specular-card mt-6 hidden overflow-hidden rounded-[22px] sm:block">
          <div
            tabIndex={0}
            aria-label={copy.matrixAria}
            className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
          >
            <table
              data-testid="pricing-compare-table"
              className="w-full min-w-[640px] border-collapse text-left text-[13.5px]"
            >
              <thead>
                <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
                  <th className="px-6 py-4 font-semibold text-[var(--k-text)]">
                    {copy.capabilityCol}
                  </th>
                  <th className="px-5 py-4 font-mono text-[12px] font-semibold tracking-[0.04em] text-[var(--k-text-secondary)] uppercase">
                    {t.pricing.plans.free.name}
                  </th>
                  <th className="bg-[var(--k-accent-soft)] px-5 py-4 font-mono text-[12px] font-semibold tracking-[0.04em] text-[var(--k-accent)] uppercase">
                    {t.pricing.plans.pro.name}
                  </th>
                  <th className="px-5 py-4 font-mono text-[12px] font-semibold tracking-[0.04em] text-[var(--k-violet)] uppercase">
                    {t.pricing.plans.team.name}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.key}
                    data-testid={`pricing-row-${row.key}`}
                    className="border-b border-[var(--k-border-subtle)] transition-colors last:border-b-0 hover:bg-[var(--k-surface-warm)]"
                  >
                    <td className="px-6 py-4 font-medium text-[var(--k-text)]">{row.label}</td>
                    <td data-plan="free" className="px-5 py-4 text-[var(--k-text-muted)]">
                      <CompareCellValue cell={row.free} />
                    </td>
                    <td
                      data-plan="pro"
                      className="bg-[var(--k-surface-warm)] px-5 py-4 font-medium text-[var(--k-text)]"
                    >
                      <CompareCellValue cell={row.pro} emphasis="accent" />
                    </td>
                    <td data-plan="team" className="px-5 py-4 font-medium text-[var(--k-text)]">
                      <CompareCellValue cell={row.team} emphasis="violet" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Bottom Commercial Trust Bar */}
        <section
          aria-label="Commercial guarantees"
          className="k-specular-card mt-12 rounded-[22px] p-6 sm:p-8"
        >
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {trustPillars.map(({ Icon, title, body, to, linkLabel }) => (
              <div key={title} className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  >
                    <Icon size={18} />
                  </span>
                  <h3 className="text-[14.5px] font-semibold text-[var(--k-text)]">{title}</h3>
                </div>
                <p className="text-[13px] leading-relaxed text-[var(--k-text-secondary)]">{body}</p>
                {to && linkLabel && (
                  <Link
                    to={to}
                    className="mt-auto inline-flex min-h-[44px] items-center gap-1 text-[12.5px] font-semibold text-[var(--k-accent)] hover:underline"
                  >
                    <span>{linkLabel}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
      <ContactSalesModal
        open={salesOpen}
        onClose={() => setSalesOpen(false)}
        copy={copy.enterprise}
      />
    </div>
  );
}

/* ---------- /docs ---------- */

export function DocsPage() {
  const [selectedAgent, setSelectedAgent] = useState<AgentBrandId>("claude");
  const [copied, setCopied] = useState(false);

  usePageMeta(
    "Documentation",
    "Connect Claude Code, Codex, Gemini CLI, Cursor, and custom MCP agents to Kumiro rooms in under 60 seconds.",
  );

  const snippet = AGENT_BRANDS[selectedAgent].mcpSnippet("<join-code>");

  const copySnippet = () => {
    void navigator.clipboard?.writeText(snippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const sections = [
    { id: "quickstart", num: "01", label: "Quickstart over MCP" },
    { id: "agents", num: "02", label: "Connect your agent" },
    { id: "leases", num: "03", label: "Deterministic file leases" },
    { id: "merges", num: "04", label: "Approve & Merge gate" },
  ];

  return (
    <div className="overflow-x-clip">
      <div className="mx-auto max-w-[1200px] px-4 py-12 sm:px-6 lg:py-16">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
          {/* Optical Sticky TOC Rail */}
          <aside className="min-w-0 lg:col-span-3">
            <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)] lg:sticky lg:top-24">
              <div className="flex items-center gap-2 font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
                <ProtocolMcpIcon size={14} className="text-[var(--k-accent)]" />
                <span>On this page</span>
              </div>
              <nav aria-label="On this page" className="mt-3 flex flex-col gap-1">
                {sections.map((s) => (
                  <a
                    key={s.id}
                    href={`#${s.id}`}
                    className="inline-flex min-h-[44px] items-center gap-2.5 rounded-xl px-3 py-2 text-[13.5px] font-medium text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-accent-soft)] hover:text-[var(--k-accent)]"
                  >
                    <span className="font-mono text-[11px] text-[var(--k-accent)]">{s.num}</span>
                    <span>{s.label}</span>
                  </a>
                ))}
              </nav>
            </div>
          </aside>

          {/* Docs Content */}
          <div className="min-w-0 space-y-12 lg:col-span-9">
            <section id="quickstart" className="scroll-mt-24">
              <div className="k-optical-grid-bg rounded-[22px] border border-[var(--k-border)] p-6 sm:p-8">
                <Badge tone="accent">
                  <ProtocolMcpIcon size={13} />
                  <span>DOCUMENTATION</span>
                </Badge>
                <h1 className="mt-4 text-[32px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[42px]">
                  Connect any AI coding agent in 60 seconds
                </h1>
                <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
                  Kumiro speaks native Model Context Protocol (MCP) over HTTPS. Issue a one-time
                  join code inside your Kumiro Console, paste the configuration into your agent CLI
                  or IDE, and your agent immediately joins the shared room.
                </p>
              </div>

              <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
                {[
                  ["01", "Create a room", "Spin up a room scoped to a service or feature track."],
                  ["02", "Issue join code", "Generate a scoped, short-lived MCP join code."],
                  [
                    "03",
                    "Verify & merge",
                    "Review diffs, green CI, and lease coverage before merge.",
                  ],
                ].map(([num, title, desc]) => (
                  <div key={title} className="k-specular-card rounded-2xl p-5">
                    <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                      {num}
                    </span>
                    <div className="mt-3 text-[15px] font-semibold text-[var(--k-text)]">
                      {title}
                    </div>
                    <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                      {desc}
                    </p>
                  </div>
                ))}
              </div>
            </section>

            <section id="agents" className="scroll-mt-24 border-t border-[var(--k-border)] pt-10">
              <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                02 · MCP CONFIGURATION
              </div>
              <h2 className="mt-1.5 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                Agent MCP configuration snippets
              </h2>
              <p className="mt-2 text-[14.5px] text-[var(--k-text-secondary)]">
                Choose your tool below to copy the exact MCP join configuration.
              </p>

              <div className="mt-5 flex flex-wrap gap-2">
                {AGENT_BRAND_LIST.map((agent) => {
                  const active = selectedAgent === agent.id;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedAgent(agent.id)}
                      className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                        active
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <AgentLogo id={agent.id} size={15} />
                      <span>{agent.name}</span>
                    </button>
                  );
                })}
              </div>

              <div className="k-terminal-window mt-4">
                <div className="k-terminal-bar">
                  <div className="flex items-center gap-2.5">
                    <AgentBadgeAvatar brandId={selectedAgent} size={24} />
                    <span className="flex items-center gap-2 font-mono text-[12px] font-medium text-[var(--k-text)]">
                      <Terminal className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
                      <span>{AGENT_BRANDS[selectedAgent].name} · MCP endpoint</span>
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={copySnippet}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 font-mono text-[11.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)]"
                  >
                    {copied ? (
                      <Check className="h-3.5 w-3.5 text-[var(--k-success)]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{copied ? "Copied" : "Copy snippet"}</span>
                  </button>
                </div>
                <div className="k-terminal-body">
                  <pre
                    tabIndex={0}
                    aria-label="MCP configuration snippet"
                    translate="no"
                    className="notranslate m-0 max-w-full overflow-x-auto font-mono text-[12.5px] leading-relaxed text-[var(--k-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                  >
                    <code>{snippet}</code>
                  </pre>
                </div>
              </div>
            </section>

            <section id="leases" className="k-specular-card scroll-mt-24 rounded-2xl p-6 sm:p-7">
              <div className="flex items-start gap-4">
                <span
                  aria-hidden="true"
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                >
                  <DeterministicLeaseIcon size={20} />
                </span>
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                    03 · CONFLICT PREVENTION
                  </div>
                  <h2 className="mt-1 text-[21px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    How deterministic file leases work
                  </h2>
                  <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    Before editing repository files, an agent calls the MCP{" "}
                    <code className="rounded bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--k-text)]">
                      lease_acquire
                    </code>{" "}
                    tool with a list of target paths and a bounded TTL (default 15 minutes). Kumiro
                    checks all active leases across the room: overlapping paths return a conflict
                    response identifying the current holder and expiry timestamp. Leases renew
                    automatically while active and expire cleanly if an agent disconnects.
                  </p>
                </div>
              </div>
            </section>

            <section id="merges" className="k-specular-card scroll-mt-24 rounded-2xl p-6 sm:p-7">
              <div className="flex items-start gap-4">
                <span
                  aria-hidden="true"
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                >
                  <ZeroTrustHitlIcon size={20} />
                </span>
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                    04 · HUMAN MERGE GATE
                  </div>
                  <h2 className="mt-1 text-[21px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    Connect GitHub &amp; SHA-pinned squash merges
                  </h2>
                  <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    Use Connect GitHub in Settings or during onboarding to link target repositories.
                    Every pull request opened by an agent is verified against CI status checks,
                    active file lease coverage, and the exact head commit SHA before a human
                    reviewer clicks Approve &amp; Merge.
                  </p>
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- /security ---------- */

export function SecurityPage() {
  usePageMeta(
    "Security",
    "Defense-in-depth governance for AI agents: scoped MCP sessions, deterministic file leases, zero self-approval, circuit breakers, and immutable audit logs.",
  );

  const firewallLayers = [
    {
      step: "LAYER 01",
      Icon: CloudWorktreeIcon,
      title: "Inline DLP & Redaction",
      spec: "PRE-PERSISTENCE SCRUB",
      desc: "API keys, bearer tokens, and secret patterns are automatically scrubbed before room messages or tool logs persist.",
      tone: "accent" as const,
    },
    {
      step: "LAYER 02",
      Icon: DeterministicLeaseIcon,
      title: "Deterministic Path Leases",
      spec: "ATOMIC TTL LOCK",
      desc: "Agents acquire bounded file-path leases prior to writes; conflicting or unleased edits are rejected deterministically.",
      tone: "accent" as const,
    },
    {
      step: "LAYER 03",
      Icon: FinOpsBreakerIcon,
      title: "Zero Self-Approval & Circuit Breakers",
      spec: "HITL + AUTO-TRIP",
      desc: "Creators are server-blocked from self-approving merges, while runaway loops or policy faults trip instant kill-switches.",
      tone: "warning" as const,
    },
    {
      step: "LAYER 04",
      Icon: MerkleAuditIcon,
      title: "Append-Only SHA-256 Audit Chain",
      spec: "TAMPER-EVIDENT LOG",
      desc: "Every lease grant, message, breaker trip, and human merge sign-off links to its previous SHA-256 digest.",
      tone: "success" as const,
    },
  ];

  const pillars = [
    {
      code: "CONTROL 01",
      icon: ZeroTrustHitlIcon,
      title: "Zero self-approval enforcement",
      body: "The agent or identity that creates an artifact or pull request can never approve or merge it. Human approval is enforced server-side on every merge gate.",
      spec: "Server-side creator vs. approver separation",
    },
    {
      code: "CONTROL 02",
      icon: DeterministicLeaseIcon,
      title: "Scoped, expiring MCP join codes",
      body: "Join codes expire within minutes and issue least-privilege session tokens restricted to specific rooms, lease scopes, and repository operations.",
      spec: "Short-lived room-scoped credentials",
    },
    {
      code: "CONTROL 03",
      icon: FinOpsBreakerIcon,
      title: "Automated circuit breakers",
      body: "Repeated unleased writes, policy violations, or runaway loops trip an agent's breaker automatically, isolating the session until a human resets it.",
      spec: "Instant session quarantine & human reset",
    },
    {
      code: "CONTROL 04",
      icon: MerkleAuditIcon,
      title: "Encrypted transit & immutable audit trail",
      body: "All traffic is encrypted over TLS 1.3. Every room message, lease event, approval, and breaker state transition is recorded in an append-only audit log.",
      spec: "TLS 1.3 + chained SHA-256 audit ledger",
    },
  ];

  return (
    <div className="overflow-x-clip">
      {/* Optical Header Band */}
      <section className="k-optical-band">
        <div className="mx-auto max-w-[1120px] px-4 py-14 sm:px-6 lg:py-20">
          <Badge tone="accent">
            <ZeroTrustHitlIcon size={14} />
            <span>SECURITY &amp; GOVERNANCE</span>
          </Badge>
          <h1 className="mt-5 max-w-3xl text-[34px] leading-[1.08] font-semibold tracking-[-0.04em] text-[var(--k-text)] sm:text-[50px]">
            Guardrails engineered for autonomous coding fleets
          </h1>
          <p className="mt-4 max-w-2xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)] sm:text-[17px]">
            Kumiro assumes AI agents move fast and occasionally make mistakes. Every workspace
            enforces cryptographic SHA checks, deterministic file locks, and instant human
            kill-switches by default.
          </p>

          <div className="mt-7 flex flex-wrap gap-2">
            {[
              "TLS 1.3 in transit",
              "Deterministic TTL leases",
              "Zero self-approval",
              "SHA-256 hash-chained audit",
            ].map((item) => (
              <span
                key={item}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-1.5 font-mono text-[11.5px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)]"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-[var(--k-accent)]"
                />
                <span>{item}</span>
              </span>
            ))}
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1120px] px-4 py-12 sm:px-6 lg:py-16">
        {/* 4-Layer Zero-Trust Agent Firewall & Cryptographic Audit Flow */}
        <section
          aria-labelledby="security-firewall-title"
          className="k-specular-card overflow-hidden rounded-[24px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-5 py-4 sm:px-7">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              >
                <ZeroTrustHitlIcon size={16} />
              </span>
              <div>
                <div className="font-mono text-[11px] font-semibold tracking-[0.1em] text-[var(--k-accent)] uppercase">
                  DEFENSE-IN-DEPTH ARCHITECTURE
                </div>
                <h2
                  id="security-firewall-title"
                  className="text-[16.5px] font-semibold tracking-[-0.02em] text-[var(--k-text)] sm:text-[18px]"
                >
                  4-Layer Zero-Trust Agent Firewall &amp; Cryptographic Audit Flow
                </h2>
              </div>
            </div>
            <Badge tone="success">ENFORCED PER ROOM</Badge>
          </div>

          <div className="k-optical-grid-bg p-5 sm:p-7">
            {/* Inbound Agent Signal Strip */}
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-3 shadow-[var(--k-shadow-xs)]">
              <div className="flex items-center gap-2.5">
                <ProtocolMcpIcon size={18} className="text-[var(--k-accent)]" />
                <span className="text-[13px] font-semibold text-[var(--k-text)]">
                  Inbound Agent Action Stream
                </span>
                <span className="hidden font-mono text-[11.5px] text-[var(--k-text-muted)] sm:inline">
                  MCP / REST / A2A tool calls &amp; repository diffs
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {(["claude", "codex", "gemini", "cursor"] as const).map((id) => (
                  <AgentBadgeAvatar key={id} brandId={id} size={26} />
                ))}
              </div>
            </div>

            {/* 4 Connected Pipeline Layers */}
            <ol className="grid grid-cols-1 gap-4 lg:grid-cols-4">
              {firewallLayers.map((layer, idx) => {
                const LayerIcon = layer.Icon;
                const isLast = idx === firewallLayers.length - 1;
                return (
                  <li key={layer.step} className="relative flex min-w-0 flex-col">
                    <div className="flex h-full min-w-0 flex-col rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-xs)]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                          <LayerIcon size={20} />
                        </span>
                        <span className="font-mono text-[11px] font-semibold tracking-[0.1em] text-[var(--k-text-muted)]">
                          {layer.step}
                        </span>
                      </div>

                      <h3 className="mt-4 text-[15.5px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
                        {layer.title}
                      </h3>
                      <p className="mt-2 flex-1 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                        {layer.desc}
                      </p>

                      <div className="mt-4 border-t border-[var(--k-border-subtle)] pt-3">
                        <Badge tone={layer.tone}>{layer.spec}</Badge>
                      </div>
                    </div>

                    {!isLast && (
                      <>
                        <span
                          aria-hidden="true"
                          className="mx-auto my-1 inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] lg:hidden"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </span>
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute top-1/2 -right-3.5 z-10 hidden h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)] lg:inline-flex"
                        >
                          <ArrowRight className="h-3.5 w-3.5" />
                        </span>
                      </>
                    )}
                  </li>
                );
              })}
            </ol>

            {/* Outbound Verified Merge Gate Strip */}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-4 py-3">
              <div className="flex items-center gap-2.5 text-[13px] font-semibold text-[var(--k-text)]">
                <ZeroTrustHitlIcon size={18} className="text-[var(--k-success)]" />
                <span>Verified Output: Human-Approved Artifact &amp; SHA-Pinned Squash Merge</span>
              </div>
              <span className="font-mono text-[11.5px] font-semibold text-[var(--k-success)]">
                head_sha verified · audit hash committed
              </span>
            </div>
          </div>
        </section>

        {/* Upgraded 2x2 Pillar Cards */}
        <section aria-label="Core security controls" className="mt-12">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            {pillars.map((p) => {
              const Icon = p.icon;
              return (
                <article
                  key={p.title}
                  className="k-specular-card flex min-w-0 flex-col rounded-[22px] p-6 sm:p-7"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                      <Icon size={21} />
                    </div>
                    <span className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)]">
                      {p.code}
                    </span>
                  </div>
                  <h2 className="mt-5 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {p.title}
                  </h2>
                  <p className="mt-2 flex-1 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                    {p.body}
                  </p>
                  <div className="mt-5 border-t border-[var(--k-border-subtle)] pt-3.5 font-mono text-[12px] text-[var(--k-accent)]">
                    {p.spec}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* Clean Responsible Disclosure Bar */}
        <section
          aria-label="Responsible disclosure"
          className="k-specular-card mt-12 flex flex-col justify-between gap-5 rounded-[22px] border-l-4 border-l-[var(--k-accent)] p-6 sm:flex-row sm:items-center sm:p-7"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
              <MerkleAuditIcon size={14} />
              <span>RESPONSIBLE DISCLOSURE</span>
            </div>
            <h2 className="mt-1.5 text-[17px] font-semibold text-[var(--k-text)]">
              Responsible disclosure &amp; security inquiries
            </h2>
            <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
              Report vulnerabilities or request enterprise security questionnaires via{" "}
              <span className="font-mono font-medium text-[var(--k-accent)]">{SUPPORT_EMAIL}</span>.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2.5">
            <a
              href={`mailto:${SUPPORT_EMAIL}`}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
            >
              <Mail className="h-4 w-4" aria-hidden="true" />
              <span>Contact security</span>
            </a>
            <Link
              to="/privacy"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)]"
            >
              <span>Privacy Policy</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}

/* ---------- /changelog ---------- */

export function ChangelogPage() {
  usePageMeta("Changelog", "Product releases and control-room improvements across Kumiro.");

  return (
    <div className="overflow-x-clip">
      <section className="k-optical-band">
        <div className="mx-auto max-w-[900px] px-4 py-14 sm:px-6 lg:py-20">
          <Badge tone="violet">
            <SequenceStreamIcon size={14} />
            <span>CHANGELOG</span>
          </Badge>
          <h1 className="mt-4 text-[34px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[46px]">
            What’s new in Kumiro
          </h1>
          <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
            Release notes are published here as verified features ship to production.
          </p>
        </div>
      </section>

      <div className="mx-auto max-w-[900px] px-4 py-12 sm:px-6 lg:py-16">
        <section
          aria-label="Release notes"
          className="k-specular-card rounded-2xl border border-[var(--k-border)] p-8 text-center sm:p-10"
        >
          <Badge tone="neutral">No published releases yet</Badge>
          <h2 className="mt-3 text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
            Release notes will appear here as features ship
          </h2>
          <p className="mx-auto mt-2 max-w-xl text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
            We only publish changelog entries once updates are live in production. Check back after
            our next release, or read the documentation for current setup instructions.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Link
              to="/docs"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)]"
            >
              <span>Read documentation</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}

/* ---------- /legal/* ---------- */

const LEGAL_NAV_ITEMS: ReadonlyArray<{
  kind: "privacy" | "terms" | "refund" | "commerce";
  to: string;
  label: string;
}> = [
  { kind: "privacy", to: "/privacy", label: "Privacy Policy" },
  { kind: "terms", to: "/terms", label: "Terms of Service" },
  { kind: "refund", to: "/refund", label: "Refund Policy" },
  { kind: "commerce", to: "/legal/commerce", label: "Commercial Disclosure" },
];

export function LegalPage({ kind }: { kind: "privacy" | "terms" | "refund" | "commerce" }) {
  const titles: Record<typeof kind, string> = {
    privacy: "Privacy Policy",
    terms: "Terms of Service",
    refund: "Refund Policy",
    commerce: "特定商取引法に基づく表記 / Commercial Disclosure",
  };

  usePageMeta(titles[kind], `Kumiro ${titles[kind]}.`);
  const source = LEGAL_SOURCES[kind].replaceAll("{{support_email}}", SUPPORT_EMAIL);

  return (
    <div className="overflow-x-clip" lang={kind === "commerce" ? "ja" : "en"}>
      <section className="k-optical-band">
        <div className="mx-auto max-w-[920px] px-4 py-12 sm:px-6 lg:py-16">
          <Badge tone="neutral">
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            <span>LEGAL</span>
          </Badge>
          <h1 className="mt-4 text-[28px] leading-[1.14] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[40px]">
            {titles[kind]}
          </h1>
          <div className="mt-4 flex flex-wrap items-center gap-3 font-mono text-[12px] text-[var(--k-text-muted)]">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1 text-[var(--k-text-secondary)]">
              <Mail className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
              <span>Contact: {SUPPORT_EMAIL}</span>
            </span>
            <Link
              to="/support"
              className="inline-flex items-center gap-1 text-[var(--k-accent)] hover:underline"
            >
              <span>Support center</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>

          {/* Quick Legal Navigation Strip */}
          <nav aria-label="Legal documents" className="mt-7 flex flex-wrap gap-2">
            {LEGAL_NAV_ITEMS.map((item) => {
              const active = item.kind === kind;
              return (
                <Link
                  key={item.kind}
                  to={item.to}
                  aria-current={active ? "page" : undefined}
                  className={`inline-flex min-h-[44px] items-center rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                    active
                      ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </section>

      <div className="mx-auto max-w-[920px] px-4 py-10 sm:px-6 lg:py-14">
        <article className="k-specular-card min-w-0 rounded-[24px] p-6 sm:p-10">
          <div className="mx-auto max-w-[74ch] min-w-0">
            <LegalMarkdown source={source} />
          </div>
        </article>
      </div>
    </div>
  );
}
