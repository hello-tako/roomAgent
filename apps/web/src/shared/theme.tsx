import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type ThemeMode = "dark" | "light";

interface ThemeContextValue {
  theme: ThemeMode;
  setTheme: (next: ThemeMode) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function applyLightDocumentTheme(): void {
  if (typeof document === "undefined") return;
  document.documentElement?.setAttribute?.("data-theme", "light");
  document.documentElement?.classList?.remove?.("dark");
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>("light");

  const setTheme = useCallback<ThemeContextValue["setTheme"]>(() => {
    setThemeState("light");
    applyLightDocumentTheme();
    if (typeof window !== "undefined") {
      try {
        window.localStorage?.setItem?.("kumiro_theme", "light");
      } catch {
        // Storage may be unavailable in restricted contexts.
      }
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme("light");
  }, [setTheme]);

  useEffect(() => {
    applyLightDocumentTheme();
  }, [theme]);

  const value = useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, setTheme, toggleTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within ThemeProvider");
  return ctx;
}
