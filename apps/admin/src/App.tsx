import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  LockKeyhole,
  Menu,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
  X,
} from "lucide-react";
import { api, ApiError, isRow, overviewData, rowList, type Row } from "./api";
import { ControlPlaneV2 } from "./ControlPlaneV2";
import { parseRoute, sections, type Route } from "./model";
import {
  InternalLink,
  Organization,
  Overview,
  Records,
  W7CommercialOpsPanel,
  type Actions,
  type Mutation,
} from "./views";
import { BrandMark } from "@ai-company/ui/BrandMark";
import {
  applyDocumentTheme,
  readStoredTheme,
  subscribeThemeShortcut,
  subscribeThemeStorage,
  writeStoredTheme,
  type ThemeMode,
} from "@ai-company/ui/theme";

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

function AdminThemeToggle({ theme, onToggle }: { theme: ThemeMode; onToggle: () => void }) {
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
function Identity() {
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
    <Workspace revoke={revoke} theme={theme} onToggleTheme={toggleTheme} />
  ) : (
    <AccessGate gate={gate} retry={verify} theme={theme} onToggleTheme={toggleTheme} />
  );
}
type Resource =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "commercial" }
  | { kind: "control-plane" }
  | { kind: "overview"; data: ReturnType<typeof overviewData> }
  | { kind: "list"; data: Row[] }
  | { kind: "detail"; data: Row };
function Workspace({
  revoke,
  theme,
  onToggleTheme,
}: {
  revoke: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
}) {
  const [path, setPath] = useState(location.pathname),
    [open, setOpen] = useState(false),
    [version, refresh] = useState(0);
  const rail = useRef<HTMLElement>(null),
    menu = useRef<HTMLButtonElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    content = useRef(false),
    returnToMenu = useRef(false);
  const navigate = (to: string) => {
    history.pushState(null, "", to);
    setPath(location.pathname);
    setOpen(false);
    content.current = true;
  };
  useEffect(() => {
    const pop = () => {
      setPath(location.pathname);
      setOpen(false);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  useEffect(() => {
    if (content.current) {
      heading.current?.focus();
      content.current = false;
    }
  }, [path, open]);
  const close = () => {
    returnToMenu.current = true;
    setOpen(false);
  };
  useEffect(() => {
    if (!open) {
      if (returnToMenu.current) {
        menu.current?.focus();
        returnToMenu.current = false;
      }
      return;
    }
    const controls = () => rail.current?.querySelectorAll<HTMLElement>("button, a[href]");
    const items = controls();
    items?.[0]?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key === "Tab" && items?.length) {
        const first = items[0],
          last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    const size = window.matchMedia("(min-width:801px)");
    const resize = () => {
      if (size.matches) setOpen(false);
    };
    size.addEventListener("change", resize);
    window.addEventListener("keydown", key);
    return () => {
      size.removeEventListener("change", resize);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  const route = parseRoute(path),
    section = sections.find((s) => s.id === route?.section);
  const name = route?.org ? "Organization detail" : (section?.title ?? "Page not found");
  useEffect(() => {
    document.title = name + " · Kumiro Admin";
  }, [name]);
  return (
    <div className="shell">
      <a href="#content" className="skip">
        Skip to content
      </a>
      <aside
        ref={rail}
        role={open ? "dialog" : undefined}
        aria-modal={open || undefined}
        aria-label={open ? "Platform navigation" : undefined}
        className={"rail" + (open ? " open" : "")}
        id="admin-navigation"
      >
        <div className="railBrand">
          <Identity />
          <button onClick={close} className="closeMenu" aria-label="Close navigation">
            <X size={18} />
          </button>
        </div>
        <nav aria-label="Platform navigation">
          {["Workspace", "Platform"].map((group) => (
            <div className="navGroup" key={group}>
              <p className="eyebrow">{group}</p>
              {sections
                .filter((s) => s.group === group)
                .map((s) => (
                  <a
                    key={s.id}
                    href={s.id === "overview" ? "/" : "/" + s.id}
                    aria-current={s.id === route?.section ? "page" : undefined}
                    onClick={(e) => {
                      if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                        e.preventDefault();
                        navigate(s.id === "overview" ? "/" : "/" + s.id);
                      }
                    }}
                  >
                    <s.icon size={17} />
                    {s.label}
                  </a>
                ))}
            </div>
          ))}
        </nav>
        <div className="railFoot">
          <span className="secureIcon">
            <ShieldCheck size={19} />
          </span>
          <div>
            <b>Restricted workspace</b>
            <small>Platform admin access</small>
          </div>
        </div>
      </aside>
      <div className="mainCol" inert={open || undefined}>
        <header className="top">
          <button
            ref={menu}
            className="iconButton menuToggle"
            onClick={() => setOpen(!open)}
            aria-controls="admin-navigation"
            aria-expanded={open}
            aria-label="Toggle navigation"
          >
            <Menu size={19} />
          </button>
          <span className="breadcrumbs">
            <span className="crumbRoot">
              Operations <ChevronRight size={13} />
            </span>{" "}
            <b>{section?.label ?? "Page"}</b>
          </span>
          <span className="topTools">
            <AdminThemeToggle theme={theme} onToggle={onToggleTheme} />
            <span className="securePill">
              <span />
              Access verified
            </span>
          </span>
        </header>
        <main id="content" className="main">
          <div className="intro">
            <div>
              <p className="eyebrow">
                <span className="coralDot" /> PLATFORM OPERATIONS
              </p>
              <h1 ref={heading} tabIndex={-1}>
                {name}
              </h1>
              <p className="subtitle">
                {section?.hint ?? "This address is not part of the operations workspace."}
              </p>
            </div>
            {route && (
              <button onClick={() => refresh((n) => n + 1)}>
                <RefreshCw size={15} /> Refresh
              </button>
            )}
          </div>
          {route ? (
            <DataView
              key={path}
              route={route}
              version={version}
              revoke={revoke}
              navigate={navigate}
            />
          ) : (
            <InternalLink to="/" navigate={navigate}>
              Back to overview
            </InternalLink>
          )}
        </main>
      </div>
    </div>
  );
}
function Confirm({
  change,
  onClose,
  onSuccess,
  revoke,
}: {
  change: Mutation;
  onClose: () => void;
  onSuccess: () => void;
  revoke: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    inFlight = useRef(false),
    key = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  const submit = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(false);
    try {
      await api.change(change.route, change.body, key.current);
      onSuccess();
    } catch (e) {
      if (e instanceof ApiError && e.denied) revoke();
      else setError(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <dialog
      ref={ref}
      className="confirm"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-desc"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="confirmInner">
        <p className="eyebrow">CONFIRM CHANGE</p>
        <h2 id="confirm-title">{change.label}?</h2>
        <p id="confirm-desc">
          Target: <strong>{change.target}</strong>. This change will be recorded in the audit log.
        </p>
        {error && (
          <p role="alert">The change could not be confirmed. Retry to check this same request.</p>
        )}
        <div className="buttonRow">
          <button autoFocus disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button disabled={busy} className="primary" onClick={() => void submit()}>
            {busy ? "Submitting…" : change.label}
          </button>
        </div>
      </div>
    </dialog>
  );
}
function DataView({
  route,
  version,
  revoke,
  navigate,
}: {
  route: NonNullable<Route>;
  version: number;
  revoke: () => void;
  navigate: Actions["navigate"];
}) {
  const [query, setQuery] = useState(""),
    [counter, refresh] = useState(0),
    [res, setRes] = useState<Resource>({ kind: "loading" }),
    [change, setChange] = useState<Mutation | null>(null),
    [notice, setNotice] = useState("");
  const { section, org } = route;
  useEffect(() => {
    if (section === "commercial") {
      setRes({ kind: "commercial" });
      return;
    }
    if (section === "control-plane") {
      setRes({ kind: "control-plane" });
      return;
    }
    const c = new AbortController();
    setRes({ kind: "loading" });
    const endpoint =
      section +
      (org ? "/" + encodeURIComponent(org) : "") +
      (section === "audit" && query ? "?" + query : "");
    void api
      .get(endpoint, c.signal)
      .then((data) => {
        if (c.signal.aborted) return;
        if (section === "overview") setRes({ kind: "overview", data: overviewData(data) });
        else if (org) {
          if (!isRow(data) || data.id !== org) throw new Error("Invalid organization");
          setRes({ kind: "detail", data });
        } else setRes({ kind: "list", data: rowList(data) });
      })
      .catch((e: unknown) => {
        if (c.signal.aborted) return;
        if (e instanceof ApiError && e.denied) revoke();
        else setRes({ kind: "failed" });
      });
    return () => c.abort();
  }, [section, org, query, version, counter, revoke]);
  const filters = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const params = new URLSearchParams();
    for (const [k, v] of new FormData(e.currentTarget)) {
      if (typeof v === "string" && v.trim()) params.set(k, v.trim());
    }
    setQuery(params.toString());
  };
  const exportCsv = async () => {
    setNotice("");
    try {
      const file = await api.csv();
      const url = URL.createObjectURL(file),
        a = document.createElement("a");
      a.href = url;
      a.download = "kumiro-waitlist.csv";
      document.body.append(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setNotice("CSV export downloaded.");
    } catch (e) {
      if (e instanceof ApiError && e.denied) revoke();
      else setNotice("CSV export could not be downloaded.");
    }
  };
  const actions: Actions = {
    mutate: (c) => {
      setNotice("");
      setChange(c);
    },
    navigate,
    exportCsv: () => void exportCsv(),
  };
  return (
    <>
      {section === "audit" && (
        <form onSubmit={filters} className="panel filters">
          {[
            ["org_id", "Organization ID"],
            ["actor", "Actor"],
            ["action", "Action"],
          ].map(([k, label]) => (
            <label key={k}>
              {label}
              <input name={k} maxLength={200} autoComplete="off" />
            </label>
          ))}
          <button type="submit">Apply filters</button>
          <button type="reset" onClick={() => setQuery("")}>
            Clear
          </button>
        </form>
      )}
      {notice && (
        <p role="status" className="notice">
          <CheckCircle2 size={16} />
          {notice}
        </p>
      )}
      {res.kind === "loading" ? (
        <div className="panel message" role="status">
          Loading records…
        </div>
      ) : res.kind === "failed" ? (
        <div className="panel message" role="alert">
          <AlertCircle size={19} />
          <span>Records could not be loaded.</span>
          <button onClick={() => refresh((n) => n + 1)}>Try again</button>
        </div>
      ) : res.kind === "commercial" ? (
        <W7CommercialOpsPanel revoke={revoke} refreshKey={version} />
      ) : res.kind === "control-plane" ? (
        <ControlPlaneV2 revoke={revoke} refreshKey={version} />
      ) : res.kind === "overview" ? (
        <Overview data={res.data} navigate={navigate} />
      ) : res.kind === "detail" ? (
        <Organization row={res.data} actions={actions} />
      ) : section !== "overview" && section !== "commercial" && section !== "control-plane" ? (
        <Records kind={section} rows={res.data} actions={actions} />
      ) : null}
      {change && (
        <Confirm
          change={change}
          onClose={() => setChange(null)}
          revoke={revoke}
          onSuccess={() => {
            setChange(null);
            setNotice("Change confirmed.");
            refresh((n) => n + 1);
          }}
        />
      )}
    </>
  );
}
