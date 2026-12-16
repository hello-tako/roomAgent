import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { LockKeyhole, RefreshCw } from "lucide-react";
import { api, ApiError } from "./api";
import { AdminThemeToggle, Identity } from "./chrome";
import {
  applyDocumentTheme,
  readStoredTheme,
  subscribeThemeShortcut,
  subscribeThemeStorage,
  writeStoredTheme,
  type ThemeMode,
} from "@ai-company/ui/theme";

const AdminWorkspace = lazy(() =>
  import("./AdminWorkspace").then((mod) => ({ default: mod.Workspace })),
);

type Gate = "checking" | "denied" | "unavailable" | "allowed";

function useAdminTheme() {
  const [theme, setTheme] = useState<ThemeMode>(() => readStoredTheme());

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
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
      setTheme(next);
      applyDocumentTheme(next);
    });
  }, []);

  useEffect(() => {
    return subscribeThemeShortcut(toggleTheme);
  }, [toggleTheme]);

  return { theme, toggleTheme };
}

export function AccessGate({
  gate,
  retry,
  theme = "light",
  onToggleTheme,
}: {
  gate: Exclude<Gate, "allowed">;
  retry: () => void;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
}) {
  return (
    <main className="gate">
      <div className="gateHead">
        <Identity />
        {onToggleTheme && <AdminThemeToggle theme={theme} onToggle={onToggleTheme} />}
      </div>
      <section className="panel">
        <span className="gateIcon">
          <LockKeyhole size={22} />
        </span>
        <p className="eyebrow">ACCESS CONTROL</p>
        <h1>
          {gate === "checking"
            ? "Verifying access"
            : gate === "denied"
              ? "Access denied"
              : "Access unavailable"}
        </h1>
        <p role="status">
          {gate === "checking"
            ? "Checking your session."
            : gate === "denied"
              ? "403 · This session does not have permission to continue."
              : "Your session could not be verified. No records were loaded."}
        </p>
        {gate !== "checking" && (
          <button onClick={retry}>
            <RefreshCw size={15} /> Check again
          </button>
        )}
      </section>
    </main>
  );
}

export function App() {
  const [gate, setGate] = useState<Gate>("checking"),
    [attempt, setAttempt] = useState(0);
  const { theme, toggleTheme } = useAdminTheme();
  const revoke = useCallback(() => setGate("denied"), []);
  const verify = useCallback(() => {
    setGate("checking");
    setAttempt((n) => n + 1);
  }, []);
  useEffect(() => {
    const c = new AbortController();
    void api
      .authorize(c.signal)
      .then(() => {
        if (!c.signal.aborted) setGate("allowed");
      })
      .catch((e: unknown) => {
        if (!c.signal.aborted)
          setGate(e instanceof ApiError && e.denied ? "denied" : "unavailable");
      });
    return () => c.abort();
  }, [attempt]);
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === "visible") verify();
    };
    const shown = (e: PageTransitionEvent) => {
      if (e.persisted) verify();
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", shown);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pageshow", shown);
    };
  }, [verify]);
  return gate === "allowed" ? (
    <Suspense
      fallback={
        <main className="gate">
          <div className="gateHead">
            <Identity />
            <AdminThemeToggle theme={theme} onToggle={toggleTheme} />
          </div>
          <section className="panel">
            <p className="eyebrow">PLATFORM OPERATIONS</p>
            <p role="status">Loading admin workspace…</p>
          </section>
        </main>
      }
    >
      <AdminWorkspace revoke={revoke} theme={theme} onToggleTheme={toggleTheme} />
    </Suspense>
  ) : (
    <AccessGate gate={gate} retry={verify} theme={theme} onToggleTheme={toggleTheme} />
  );
}
