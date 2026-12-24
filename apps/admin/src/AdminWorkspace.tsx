import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  CreditCard,
  Menu,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { ThemeMode } from "@ai-company/ui/theme";
import { api, ApiError, isRow, overviewData, rowList, type Row } from "./api";
import { AdminThemeToggle, Identity } from "./chrome";
import { isW7AdminOpsEnabled, parseRoute, sections, type Route } from "./model";
import {
  InternalLink,
  Organization,
  Overview,
  Records,
  type Actions,
  type Mutation,
} from "./views";

const ControlPlaneV2 = lazy(() =>
  import("./ControlPlaneV2").then((mod) => ({ default: mod.ControlPlaneV2 })),
);
const W7CommercialOpsPanel = lazy(() =>
  import("./W7CommercialOpsPanel").then((mod) => ({ default: mod.W7CommercialOpsPanel })),
);

type Resource =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "commercial" }
  | { kind: "control-plane" }
  | { kind: "overview"; data: ReturnType<typeof overviewData> }
  | { kind: "list"; data: Row[] }
  | { kind: "detail"; data: Row };

const COMMERCIAL_SECTION: (typeof sections)[number] = {
  id: "commercial",
  label: "Commercial Ops",
  title: "Commercial operations",
  hint: "Inspect org plans, usage meters, refund notes, abuse locks, and funnel analytics.",
  group: "Platform",
  icon: CreditCard,
};

function buildWorkspaceSections(): ReadonlyArray<(typeof sections)[number]> {
  if (sections.some((s) => s.id === "commercial")) return sections;
  const list = [...sections];
  const cpIdx = list.findIndex((s) => s.id === "control-plane");
  if (cpIdx >= 0) list.splice(cpIdx, 0, COMMERCIAL_SECTION);
  else list.push(COMMERCIAL_SECTION);
  return list;
}

const workspaceSections = buildWorkspaceSections();

function resolveWorkspaceRoute(path: string): Route {
  const parsed = parseRoute(path);
  if (parsed) return parsed;
  if (path.replace(/^\/+|\/+$/g, "") === "commercial" && isW7AdminOpsEnabled()) {
    return { section: "commercial" };
  }
  return null;
}

export function Workspace({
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
  const route = resolveWorkspaceRoute(path),
    section = workspaceSections.find((s) => s.id === route?.section);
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
              {workspaceSections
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
      if (!isW7AdminOpsEnabled()) {
        setRes({ kind: "failed" });
        return;
      }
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
        <Suspense
          fallback={
            <div className="panel message" role="status">
              Loading commercial operations…
            </div>
          }
        >
          <W7CommercialOpsPanel revoke={revoke} refreshKey={version} />
        </Suspense>
      ) : res.kind === "control-plane" ? (
        <Suspense
          fallback={
            <div className="panel message" role="status">
              Loading control plane v2…
            </div>
          }
        >
          <ControlPlaneV2 revoke={revoke} refreshKey={version} />
        </Suspense>
      ) : res.kind === "overview" ? (
        <Overview data={res.data} navigate={navigate} revoke={revoke} />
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

export default Workspace;
