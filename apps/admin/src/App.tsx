import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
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
    [attempt, setAttempt] = useState({ seq: 0, silent: false }),
    [reverifyError, setReverifyError] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);
  const gateRef = useRef<Gate>(gate);
  const { theme, toggleTheme } = useAdminTheme();
  useEffect(() => {
    gateRef.current = gate;
  }, [gate]);
  const revoke = useCallback(() => {
    genRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    gateRef.current = "denied";
    setReverifyError(false);
    setGate("denied");
  }, []);
  const verify = useCallback((silent = false) => {
    if (!silent) {
      gateRef.current = "checking";
      setReverifyError(false);
      setGate("checking");
    }
    setAttempt((prev) => ({ seq: prev.seq + 1, silent }));
  }, []);
  const retry = useCallback(() => verify(false), [verify]);
  useEffect(() => {
    const gen = ++genRef.current;
    controllerRef.current?.abort();
    const c = new AbortController();
    controllerRef.current = c;
    void api
      .authorize(c.signal)
      .then(() => {
        if (c.signal.aborted || gen !== genRef.current) return;
        gateRef.current = "allowed";
        setReverifyError(false);
        setGate("allowed");
      })
      .catch((e: unknown) => {
        if (c.signal.aborted || gen !== genRef.current) return;
        if (e instanceof ApiError && e.denied) {
          gateRef.current = "denied";
          setReverifyError(false);
          setGate("denied");
          return;
        }
        if (attempt.silent) {
          if (gateRef.current === "allowed") {
            setReverifyError(true);
            return;
          }
          gateRef.current = "unavailable";
          setReverifyError(false);
          setGate("unavailable");
          return;
        }
        gateRef.current = "unavailable";
        setReverifyError(false);
        setGate("unavailable");
      });
    return () => {
      c.abort();
      if (controllerRef.current === c) {
        controllerRef.current = null;
      }
    };
  }, [attempt]);
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === "visible" && gateRef.current !== "denied") verify(true);
    };
    const shown = (e: PageTransitionEvent) => {
      if (e.persisted && gateRef.current !== "denied") verify(true);
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", shown);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pageshow", shown);
    };
  }, [verify]);
  return gate === "allowed" ? (
    <>
      {reverifyError && (
        <div
          role="status"
          className="notice noticeError"
          style={{
            borderRadius: 0,
            borderInline: 0,
            borderTop: 0,
            justifyContent: "space-between",
          }}
        >
          <span>Could not re-verify your session. Unsaved work was kept.</span>
          <button type="button" onClick={() => verify(true)}>
            <RefreshCw size={14} /> Check again
          </button>
        </div>
      )}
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
    </>
  ) : (
    <AccessGate gate={gate} retry={retry} theme={theme} onToggleTheme={toggleTheme} />
  );
}
