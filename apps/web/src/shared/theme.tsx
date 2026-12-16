import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  applyDocumentTheme,
  normalizeTheme,
  readStoredTheme,
  resolveThemeColor,
  subscribeThemeShortcut,
  subscribeThemeStorage,
  THEME_STORAGE_KEY,
  writeStoredTheme,
  type ThemeMode,
} from "../../../../packages/ui/src/theme";
import { useOptionalLocale, type Locale } from "./i18n";

export {
  applyDocumentTheme,
  normalizeTheme,
  readStoredTheme,
  resolveThemeColor,
  THEME_STORAGE_KEY,
  writeStoredTheme,
  type ThemeMode,
};

interface ThemeContextValue {
  theme: ThemeMode;
  setTheme: (next: ThemeMode) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>(() => readStoredTheme());

  const setTheme = useCallback<ThemeContextValue["setTheme"]>((next) => {
    const normalized = normalizeTheme(next);
    setThemeState(normalized);
    writeStoredTheme(normalized);
    applyDocumentTheme(normalized);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => {
      const next: ThemeMode = prev === "dark" ? "light" : "dark";
      writeStoredTheme(next);
      applyDocumentTheme(next);
      return next;
    });
  }, []);

  useEffect(() => {
    applyDocumentTheme(theme);
  }, [theme]);

  useEffect(() => {
    return subscribeThemeStorage((next) => {
      setThemeState(next);
      applyDocumentTheme(next);
    });
  }, []);

  useEffect(() => {
    return subscribeThemeShortcut(toggleTheme);
  }, [toggleTheme]);

  const value = useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, setTheme, toggleTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within ThemeProvider");
  return ctx;
}

export function useSafeTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  const [fallbackTheme, setFallbackTheme] = useState<ThemeMode>(() =>
    ctx ? ctx.theme : readStoredTheme(),
  );

  const fallbackSetTheme = useCallback((next: ThemeMode) => {
    const normalized = normalizeTheme(next);
    setFallbackTheme(normalized);
    writeStoredTheme(normalized);
    applyDocumentTheme(normalized);
  }, []);

  const fallbackToggle = useCallback(() => {
    setFallbackTheme((prev) => {
      const next: ThemeMode = prev === "dark" ? "light" : "dark";
      writeStoredTheme(next);
      applyDocumentTheme(next);
      return next;
    });
  }, []);

  return useMemo(
    () => ctx ?? { theme: fallbackTheme, setTheme: fallbackSetTheme, toggleTheme: fallbackToggle },
    [ctx, fallbackSetTheme, fallbackTheme, fallbackToggle],
  );
}

const THEME_LABELS: Record<
  Locale,
  {
    light: string;
    dark: string;
    toDark: string;
    toLight: string;
    appearance: string;
  }
> = {
  en: {
    light: "Light",
    dark: "Dark",
    toDark: "Switch to dark mode",
    toLight: "Switch to light mode",
    appearance: "Theme",
  },
  vi: {
    light: "Sáng",
    dark: "Tối",
    toDark: "Chuyển sang giao diện tối",
    toLight: "Chuyển sang giao diện sáng",
    appearance: "Giao diện",
  },
  ja: {
    light: "ライト",
    dark: "ダーク",
    toDark: "ダークモードに切り替え",
    toLight: "ライトモードに切り替え",
    appearance: "テーマ",
  },
};

function SunGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2.2M12 19.3v2.2M4.93 4.93l1.56 1.56M17.51 17.51l1.56 1.56M2.5 12h2.2M19.3 12h2.2M4.93 19.07l1.56-1.56M17.51 6.49l1.56-1.56" />
    </svg>
  );
}

function MoonGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.6 6.6 0 0 0 11 11Z" />
    </svg>
  );
}

export function ThemeToggle({
  compact = false,
  variant = "pill",
  noTranslate = true,
  className = "",
}: {
  compact?: boolean;
  variant?: "pill" | "row" | "icon";
  noTranslate?: boolean;
  className?: string;
}) {
  const { theme, toggleTheme } = useSafeTheme();
  const locale = useOptionalLocale();
  const labels = THEME_LABELS[locale] ?? THEME_LABELS.en;
  const isDark = theme === "dark";
  const actionLabel = isDark ? labels.toLight : labels.toDark;
  const shortcutTitle = `${actionLabel} (Alt+Shift+T)`;
  const translateAttr = noTranslate ? ("no" as const) : undefined;
  const noTranslateClass = noTranslate ? "notranslate " : "";

  if (variant === "row") {
    const currentLabel = isDark ? labels.dark : labels.light;
    return (
      <button
        type="button"
        translate={translateAttr}
        onClick={toggleTheme}
        aria-pressed={isDark}
        title={shortcutTitle}
        data-testid="theme-toggle"
        data-theme-mode={theme}
        className={`${noTranslateClass}k-theme-toggle flex w-full items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] transition-colors duration-[var(--k-motion)] motion-reduce:transition-none hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)] ${className}`}
      >
        <span className="flex items-center gap-2">
          <span className="text-[var(--k-accent)]">
            {isDark ? <MoonGlyph size={14} /> : <SunGlyph size={14} />}
          </span>
          <span>{labels.appearance}</span>
        </span>
        <span className="inline-flex items-center rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
          {currentLabel}
        </span>
      </button>
    );
  }

  if (variant === "icon") {
    return (
      <button
        type="button"
        translate={translateAttr}
        onClick={toggleTheme}
        aria-pressed={isDark}
        aria-label={actionLabel}
        title={shortcutTitle}
        data-testid="theme-toggle"
        data-theme-mode={theme}
        className={`${noTranslateClass}k-theme-toggle k-btn-compact inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] transition-colors duration-[var(--k-motion)] motion-reduce:transition-none hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)] ${className}`}
      >
        {isDark ? <MoonGlyph size={15} /> : <SunGlyph size={15} />}
      </button>
    );
  }

  const slotSize = compact ? "h-7 w-7" : "h-8 w-8";
  const glyphSize = compact ? 13 : 14;

  return (
    <button
      type="button"
      translate={translateAttr}
      onClick={toggleTheme}
      aria-pressed={isDark}
      aria-label={actionLabel}
      title={shortcutTitle}
      data-testid="theme-toggle"
      data-theme-mode={theme}
      className={`${noTranslateClass}k-theme-toggle k-btn-compact group inline-flex shrink-0 items-center justify-center rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-0.5 shadow-[var(--k-shadow-xs)] transition-colors duration-[var(--k-motion)] motion-reduce:transition-none hover:border-[var(--k-accent-border)] ${className}`}
    >
      <span className="relative inline-flex items-center">
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute top-0 left-0 rounded-full border border-[var(--k-accent-border)]/50 bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] transition-transform duration-[var(--k-motion)] ease-[var(--k-ease-out)] motion-reduce:transition-none ${slotSize} ${
            isDark ? "translate-x-full" : "translate-x-0"
          }`}
        />
        <span
          className={`relative z-10 inline-flex items-center justify-center transition-colors duration-[var(--k-motion)] motion-reduce:transition-none ${slotSize} ${
            !isDark ? "text-[var(--k-accent)]" : "text-[var(--k-text-muted)]"
          }`}
        >
          <SunGlyph size={glyphSize} />
        </span>
        <span
          className={`relative z-10 inline-flex items-center justify-center transition-colors duration-[var(--k-motion)] motion-reduce:transition-none ${slotSize} ${
            isDark ? "text-[var(--k-accent)]" : "text-[var(--k-text-muted)]"
          }`}
        >
          <MoonGlyph size={glyphSize} />
        </span>
      </span>
    </button>
  );
}
