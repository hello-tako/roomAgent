import { Moon, Sun } from "lucide-react";
import { BrandMark } from "@ai-company/ui/BrandMark";
import type { ThemeMode } from "@ai-company/ui/theme";

export function AdminThemeToggle({ theme, onToggle }: { theme: ThemeMode; onToggle: () => void }) {
  const isDark = theme === "dark";
  const label = isDark ? "Switch to light mode" : "Switch to dark mode";
  return (
    <button
      type="button"
      translate="no"
      className="themeToggle notranslate"
      aria-pressed={isDark}
      aria-label={label}
      title={`${label} (Alt+Shift+T)`}
      data-testid="theme-toggle"
      data-theme-mode={theme}
      onClick={onToggle}
    >
      <span className="themeTrack" aria-hidden="true">
        <span className={"themeThumb" + (isDark ? " dark" : "")} />
        <span className={"themeSlot" + (!isDark ? " active" : "")}>
          <Sun size={13} />
        </span>
        <span className={"themeSlot" + (isDark ? " active" : "")}>
          <Moon size={13} />
        </span>
      </span>
    </button>
  );
}

export function Identity() {
  return (
    <span className="identity">
      <span className="mark" aria-hidden="true">
        <BrandMark size={32} />
      </span>
      <b>Kumiro</b>
      <span className="identityTag">Admin</span>
    </span>
  );
}
