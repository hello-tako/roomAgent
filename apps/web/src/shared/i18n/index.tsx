import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { EN } from "./en";
import { JA } from "./ja";
import type { Dictionary, Locale } from "./types";
import { VI } from "./vi";

export type { Dictionary, Locale } from "./types";

/** Select the entry matching the active locale from a complete `en`/`vi`/`ja` map. */
export function pickLocale<T>(locale: Locale, map: Record<Locale, T>): T {
  return map[locale] ?? map.en;
}

/* @kumiro-i18n-dict-start */
const DICTIONARIES: Partial<Record<Locale, Dictionary>> = { en: EN, vi: VI, ja: JA };
const LOCALE_LOADERS: Partial<Record<Locale, () => Promise<Dictionary>>> = {};
/* @kumiro-i18n-dict-end */

const IN_FLIGHT_LOCALES = new Map<Locale, Promise<Dictionary>>();

export async function preloadLocale(locale: Locale): Promise<void> {
  if (DICTIONARIES[locale]) return;
  const loader = LOCALE_LOADERS[locale];
  if (!loader) return;
  let pending = IN_FLIGHT_LOCALES.get(locale);
  if (!pending) {
    let raw: Promise<Dictionary>;
    try {
      raw = loader();
    } catch (err) {
      return Promise.reject(err);
    }
    const tracked = raw
      .then((dict) => {
        DICTIONARIES[locale] = dict;
        return dict;
      })
      .finally(() => {
        if (IN_FLIGHT_LOCALES.get(locale) === tracked) {
          IN_FLIGHT_LOCALES.delete(locale);
        }
      });
    IN_FLIGHT_LOCALES.set(locale, tracked);
    pending = tracked;
  }
  await pending;
}

export async function preloadInitialLocale(): Promise<void> {
  await preloadLocale(initialLocale());
}

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Dictionary;
}

const I18nContext = createContext<I18nContextValue | null>(null);

/** Extract `?lang=en|vi|ja` from a URL query string or full href. */
export function localeFromSearch(searchOrHref: string | undefined): Locale | null {
  if (!searchOrHref) return null;
  const hasQuery = searchOrHref.includes("?");
  const looksLikeBareQuery =
    !hasQuery && (searchOrHref.includes("lang=") || searchOrHref.startsWith("&"));
  if (!hasQuery && !looksLikeBareQuery) return null;
  const qIdx = searchOrHref.indexOf("?");
  const rawQuery = qIdx >= 0 ? searchOrHref.slice(qIdx + 1) : searchOrHref;
  const hashIdx = rawQuery.indexOf("#");
  const cleanQuery = hashIdx >= 0 ? rawQuery.slice(0, hashIdx) : rawQuery;
  try {
    const raw = new URLSearchParams(cleanQuery).get("lang")?.trim().toLowerCase();
    if (raw === "en" || raw === "vi" || raw === "ja") return raw;
  } catch {
    // Ignore malformed query strings.
  }
  return null;
}

function readWindowUrlLocale(): Locale | null {
  if (typeof window === "undefined") return null;
  const loc = window.location as { search?: string; href?: string } | undefined;
  if (!loc) return null;
  return localeFromSearch(loc.search) ?? localeFromSearch(loc.href);
}

/** URL `?lang=` first, then saved choice, then the browser's languages, so a vi/ja phone never needs page translation. */
export function initialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  const urlLocale = readWindowUrlLocale();
  if (urlLocale) return urlLocale;
  try {
    const saved = window.localStorage.getItem("kumiro_locale");
    if (saved === "en" || saved === "vi" || saved === "ja") return saved;
  } catch {
    // Storage blocked (private mode): fall through to the browser language.
  }
  return localeFromLanguages(typeof navigator !== "undefined" ? navigator.languages : []);
}

export function localeFromLanguages(languages: readonly string[] | undefined): Locale {
  for (const tag of languages ?? []) {
    const base = tag.toLowerCase().split("-")[0];
    if (base === "vi" || base === "ja" || base === "en") return base;
  }
  return "en";
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    if (typeof window === "undefined") return "en";
    return initialLocale();
  });
  const [dictVersion, setDictVersion] = useState(0);
  const mountedRef = useRef(true);
  const localeReqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    setDictVersion((v) => v + 1);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("kumiro_locale", next);
      } catch {
        // Memory-only when storage is unavailable.
      }
      if (document.documentElement) {
        document.documentElement.lang = next;
      }
    }
  }, []);

  const setLocale = useCallback(
    (next: Locale) => {
      const seq = ++localeReqRef.current;
      if (DICTIONARIES[next]) {
        applyLocale(next);
        return;
      }
      void preloadLocale(next)
        .then(() => {
          if (!mountedRef.current || localeReqRef.current !== seq) return;
          if (DICTIONARIES[next]) {
            applyLocale(next);
          }
        })
        .catch(() => {
          // Stay on the working locale when a lazy locale chunk fails to load.
        });
    },
    [applyLocale],
  );

  useEffect(() => {
    if (!DICTIONARIES[locale]) {
      let alive = true;
      void preloadLocale(locale)
        .then(() => {
          if (alive && DICTIONARIES[locale]) setDictVersion((v) => v + 1);
        })
        .catch(() => {
          // Keep rendering fallback EN dictionary when initial lazy locale fails.
        });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [locale]);

  useEffect(() => {
    if (document.documentElement) {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    const syncFromUrl = () => {
      const urlLocale = readWindowUrlLocale();
      if (!urlLocale) return;
      const seq = ++localeReqRef.current;
      if (DICTIONARIES[urlLocale]) {
        setLocaleState(urlLocale);
        return;
      }
      void preloadLocale(urlLocale)
        .then(() => {
          if (!mountedRef.current || localeReqRef.current !== seq) return;
          if (DICTIONARIES[urlLocale]) {
            setLocaleState(urlLocale);
            setDictVersion((v) => v + 1);
          }
        })
        .catch(() => {
          // Keep current working locale when offline.
        });
    };
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, t: DICTIONARIES[locale] ?? EN }),
    // dictVersion triggers re-memoization once a lazy VI/JA chunk finishes loading.
    [locale, dictVersion, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}

export function useOptionalLocale(): Locale {
  return useContext(I18nContext)?.locale ?? "en";
}

export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const { locale, setLocale } = useI18n();
  const options: Array<{ code: Locale; label: string }> = [
    { code: "en", label: "EN" },
    { code: "vi", label: "VI" },
    { code: "ja", label: "JA" },
  ];

  return (
    <div
      role="group"
      aria-label="Language switcher"
      className="inline-flex items-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-0.5"
    >
      {options.map((opt) => {
        const active = locale === opt.code;
        return (
          <button
            key={opt.code}
            type="button"
            onClick={() => setLocale(opt.code)}
            aria-pressed={active}
            className={`rounded-[9px] font-mono font-medium transition-colors ${
              compact ? "px-1.5 py-0.5 text-[10.5px]" : "px-2 py-1 text-[11.5px]"
            } ${
              active
                ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
