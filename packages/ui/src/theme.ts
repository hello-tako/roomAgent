import { themes } from "../../brand/src/tokens";

export type ThemeMode = "light" | "dark";

export const THEME_STORAGE_KEY = "kumiro:theme";

export function normalizeTheme(raw: unknown): ThemeMode {
  return raw === "dark" ? "dark" : "light";
}

export function readStoredTheme(): ThemeMode {
  if (typeof window === "undefined") return "light";
  try {
    return normalizeTheme(window.localStorage?.getItem?.(THEME_STORAGE_KEY));
  } catch {
    return "light";
  }
}

export function writeStoredTheme(next: ThemeMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem?.(THEME_STORAGE_KEY, next);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export function resolveThemeColor(mode: ThemeMode): string {
  return mode === "dark" ? themes.dark.bg : themes.light.bg;
}

export function applyDocumentTheme(next: ThemeMode): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root) {
    if (typeof root.setAttribute === "function") {
      root.setAttribute("data-theme", next);
    } else if (root.dataset) {
      root.dataset.theme = next;
    }
    root.classList?.remove?.("dark");
  }

  if (typeof document.querySelector === "function") {
    const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
    colorSchemeMeta?.setAttribute?.("content", next);

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    themeColorMeta?.setAttribute?.("content", resolveThemeColor(next));
  }
}

export function subscribeThemeStorage(onChange: (next: ThemeMode) => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
    onChange(normalizeTheme(event.newValue));
  };
  window.addEventListener("storage", handleStorage);
  return () => window.removeEventListener?.("storage", handleStorage);
}

export function subscribeThemeShortcut(onToggle: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.repeat) return;
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
    if (event.code !== "KeyT" && key !== "t") return;
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
      return;
    }
    event.preventDefault();
    onToggle();
  };
  window.addEventListener("keydown", handleKeyDown);
  return () => window.removeEventListener?.("keydown", handleKeyDown);
}
