import { Lock } from "lucide-react";
import { useEffect, useRef, type InputHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { RunnerProvider } from "../../api/agents";
import { getCatalogIconTone } from "../../shared/agent-logos";
import { useOptionalLocale } from "../../shared/i18n";
import {
  AGENT_UI as C,
  CONNECT_COPY,
  pick,
  type AgentCatalogEntry,
  type WakeTone,
} from "./agent-catalog";

export const renderOverlay = (node: ReactNode): ReactNode =>
  typeof document !== "undefined" &&
  typeof HTMLElement !== "undefined" &&
  document.body instanceof HTMLElement
    ? createPortal(node, document.body)
    : node;

const WAKE_CLS: Record<WakeTone, string> = {
  success: "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]",
  cyan: "border-[var(--k-cyan-border)] bg-[var(--k-cyan-soft)] text-[var(--k-cyan-text)]",
  warning: "border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]",
  neutral: "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]",
};

export const WakeBadge = ({ tone, children }: { tone: WakeTone; children: ReactNode }) => (
  <span
    className={`inline-flex max-w-full items-center rounded-lg border px-2 py-0.5 text-left font-mono text-[11px] leading-tight font-medium whitespace-normal shadow-[var(--k-shadow-xs)] ${WAKE_CLS[tone]}`}
  >
    {children}
  </span>
);

export function useEscapeClose(active: boolean, onClose?: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!active) return;
    const prev =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") ref.current?.();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [active]);
}

export function AgentField(p: { id: string; label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={p.wide ? "sm:col-span-2" : undefined}>
      <label htmlFor={p.id} className={C.label}>
        {p.label}
      </label>
      {p.children}
    </div>
  );
}

type AgentInputProps = {
  id: string;
  label: string;
  wide?: boolean;
  surface?: boolean;
  mono?: boolean;
  onVal: (v: string) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "className">;

export function AgentInput(props: AgentInputProps) {
  const { id, label, wide, surface, mono, onVal, type = "text", ...rest } = props;
  const cls = `${surface ? C.input : C.field}${mono ? " font-mono" : ""}`;
  return (
    <AgentField id={id} label={label} wide={wide}>
      <input
        id={id}
        type={type}
        onChange={(e) => onVal(e.target.value)}
        className={cls}
        {...rest}
      />
    </AgentField>
  );
}

export function AgentSelect(p: {
  id?: string;
  label?: string;
  aria?: string;
  value: string;
  onVal: (v: string) => void;
  opts: ReadonlyArray<readonly [string, string]>;
  cls?: string;
}) {
  const el = (
    <select
      id={p.id}
      aria-label={p.aria}
      value={p.value}
      onChange={(e) => p.onVal(e.target.value)}
      className={p.cls ?? C.field}
    >
      {p.opts.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
  return p.label && p.id ? (
    <AgentField id={p.id} label={p.label}>
      {el}
    </AgentField>
  ) : (
    el
  );
}

export function AgentArea(p: {
  id: string;
  label: string;
  rows: number;
  max: number;
  value: string;
  onVal: (v: string) => void;
}) {
  return (
    <AgentField id={p.id} label={p.label}>
      <textarea
        id={p.id}
        rows={p.rows}
        maxLength={p.max}
        value={p.value}
        onChange={(e) => p.onVal(e.target.value)}
        className={C.field}
      />
    </AgentField>
  );
}

export function ByokFields(p: {
  prefix: string;
  provider: RunnerProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  budgetUsd: string;
  keyLabel: string;
  keyRequired?: boolean;
  keyNote: string;
  surface?: boolean;
  onChange: (k: "baseUrl" | "model" | "apiKey" | "budgetUsd", v: string) => void;
}) {
  const { prefix, provider, surface, onChange } = p;
  const locale = useOptionalLocale();
  const L = (k: keyof typeof CONNECT_COPY) => pick(CONNECT_COPY[k], locale);
  const b = (k: "baseUrl" | "model" | "apiKey" | "budgetUsd", label: string, slug: string) => ({
    id: `${prefix}-${slug}`,
    label,
    surface,
    value: p[k],
    onVal: (v: string) => onChange(k, v),
  });
  return (
    <>
      {provider === "openai_compatible" && (
        <AgentInput type="url" required wide mono {...b("baseUrl", L("baseUrl"), "base-url")} />
      )}
      <AgentInput required mono {...b("model", L("model"), "model")} />
      <AgentInput
        type="number"
        min="1"
        max="1000"
        {...b("budgetUsd", L("monthlyBudget"), "budget")}
      />
      <div className={surface ? "sm:col-span-2" : undefined}>
        <AgentInput
          type="password"
          autoComplete="new-password"
          required={p.keyRequired}
          {...b("apiKey", p.keyLabel, "api-key")}
        />
        <p className="mt-1 mb-0 inline-flex items-center gap-1 text-[11px] text-[var(--k-text-muted)]">
          <Lock className="h-3 w-3 shrink-0" /> {p.keyNote}
        </p>
      </div>
    </>
  );
}

export function toneBoxStyle(id: AgentCatalogEntry["iconId"]) {
  const t = getCatalogIconTone(id);
  return {
    backgroundColor: t.soft,
    color: t.accent,
    borderColor: `color-mix(in srgb, ${t.accent} 28%, var(--k-border))`,
  };
}
