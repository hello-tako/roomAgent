import {
  Activity,
  ArrowRight,
  Building2,
  Check,
  ChevronRight,
  CircleDot,
  ClipboardList,
  Download,
  Flag,
  Github,
  Inbox,
  Radio,
  ShieldCheck,
} from "lucide-react";
import type { ReactNode } from "react";
import { bool, humanize, isRow, overviewData, str, type Row } from "./api";
import type { Section } from "./model";
export type Mutation = {
  label: string;
  route: string;
  target: string;
  body: Record<string, unknown>;
};
export type Actions = {
  navigate: (path: string) => void;
  mutate: (change: Mutation) => void;
  exportCsv: () => void;
};
const metricIcons = [Building2, Activity, Radio, CircleDot] as const;
const number = (n: number) => n.toLocaleString("en-US");
export function InternalLink({
  to,
  navigate,
  children,
  className,
}: {
  to: string;
  navigate: Actions["navigate"];
  children: ReactNode;
  className?: string;
}) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
          e.preventDefault();
          navigate(to);
        }
      }}
    >
      {children}
    </a>
  );
}
export function Overview({
  data,
  navigate,
}: {
  data: ReturnType<typeof overviewData>;
  navigate: Actions["navigate"];
}) {
  const total = data.states.reduce((n, v) => n + v.count, 0);
  const cards = [
    ["Organizations", data.orgs, "Across the platform"],
    ["Rooms", data.rooms, "Managed workspaces"],
    ["Agents online", data.agents, "Available now"],
    ["Errors · 24h", data.errors, "Recorded events"],
  ] as const;
  return (
    <>
      <div className="metrics">
        {cards.map(([label, n, caption], i) => {
          const Icon = metricIcons[i]!;
          return (
            <article className="panel metric" key={label}>
              <div className="metricTop">
                <span>{label}</span>
                <Icon size={17} aria-hidden="true" />
              </div>
              <strong>{number(n)}</strong>
              <small>{caption}</small>
            </article>
          );
        })}
      </div>
      <div className="overviewGrid">
        <section className="panel workload">
          <div className="panelHead">
            <div>
              <p className="eyebrow">WORK DISTRIBUTION</p>
              <h2>Task states</h2>
            </div>
            <span className="softpill">{number(total)} total</span>
          </div>
          {data.states.length ? (
            <ul className="stateList">
              {data.states.map(({ name, count }) => (
                <li key={name}>
                  <div>
                    <span>{humanize(name)}</span>
                    <strong>{number(count)}</strong>
                  </div>
                  <progress
                    aria-label={humanize(name) + " share of all tasks"}
                    value={count}
                    max={total || 1}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="emptyText">No task states have been recorded.</p>
          )}
          <InternalLink to="/tasks" navigate={navigate} className="textLink">
            Inspect task exceptions <ArrowRight size={15} />
          </InternalLink>
        </section>
        <section className="panel queues">
          <div className="panelHead">
            <div>
              <p className="eyebrow">QUICK LINKS</p>
              <h2>Operations desk</h2>
            </div>
          </div>
          {[
            {
              to: "/leases",
              tag: "Lease expiry",
              copy: "Review time-sensitive leases",
              icon: Activity,
            },
            {
              to: "/waitlist",
              tag: "Access requests",
              copy: "Approve or reject requests",
              icon: Inbox,
            },
            {
              to: "/github",
              tag: "GitHub connections",
              copy: "Inspect webhook deliveries",
              icon: Github,
            },
            { to: "/audit", tag: "Audit log", copy: "Trace platform changes", icon: ClipboardList },
          ].map((x) => (
            <InternalLink to={x.to} navigate={navigate} key={x.to} className="quick">
              <span className="quickIcon">
                <x.icon size={17} />
              </span>
              <span>
                <b>{x.tag}</b>
                <small>{x.copy}</small>
              </span>
              <ChevronRight size={14} />
            </InternalLink>
          ))}
        </section>
      </div>
    </>
  );
}
const columns: Record<Exclude<Section, "overview" | "flags">, [string, string][]> = {
  orgs: [
    ["name", "Organization"],
    ["id", "ID"],
    ["locked", "Access"],
  ],
  agents: [
    ["display_name", "Agent"],
    ["org_id", "Organization"],
    ["status", "Status"],
    ["last_seen_at", "Last seen"],
    ["cooldown_until", "Cooldown until"],
  ],
  tasks: [
    ["title", "Task"],
    ["org_id", "Organization"],
    ["state", "State"],
    ["reason", "Exception"],
    ["updated_at", "Updated"],
  ],
  leases: [
    ["id", "Lease"],
    ["org_id", "Organization"],
    ["task_id", "Task"],
    ["employee_id", "Owner"],
    ["expires_at", "Expires"],
  ],
  github: [
    ["repo_full_name", "Repository"],
    ["org_id", "Organization"],
    ["installation_id", "Installation"],
    ["last_delivery_at", "Last delivery"],
    ["signature_errors_24h", "Signature errors · 24h"],
  ],
  waitlist: [
    ["id", "Request"],
    ["company", "Company"],
    ["status", "Decision"],
    ["created_at", "Requested"],
  ],
  audit: [
    ["action", "Action"],
    ["org_id", "Organization"],
    ["actor", "Actor"],
    ["created_at", "Recorded"],
  ],
};
function display(row: Row, key: string) {
  if (key === "locked")
    return bool(row.locked) === null ? "Unknown" : bool(row.locked) ? "Locked" : "Open";
  const raw = str(row, key);
  if (!raw) return "Unavailable";
  if (key === "actor" && raw.includes("@")) return "Email identity"; // avoid displaying owner/contact addresses
  if (key === "state" || key === "status" || key === "reason") return humanize(raw);
  if (key.endsWith("_at") || key.endsWith("_until")) {
    const numericEpoch = /^\d{10,13}$/.test(raw) ? Number(raw) : null;
    const date =
      numericEpoch === null
        ? new Date(
            /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw,
          )
        : new Date(numericEpoch < 1e12 ? numericEpoch * 1000 : numericEpoch);
    return Number.isNaN(date.valueOf())
      ? "Unavailable"
      : date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  return raw;
}
const emptyCopy: Record<Exclude<Section, "overview">, string> = {
  orgs: "No organizations found.",
  agents: "No agents found.",
  tasks: "No task exceptions found.",
  leases: "No expiring leases found.",
  github: "No installations found.",
  waitlist: "No access requests found.",
  audit: "No matching audit events.",
  flags: "No organization flags found.",
};
function FlagButtons({ r, mutate }: { r: Row; mutate: Actions["mutate"] }) {
  const id = str(r, "org_id");
  return (
    <div className="flagGrid">
      {(["signup", "memory", "dag"] as const).map((k) => {
        const current = bool(r[k]);
        const label = k === "dag" ? "DAG" : humanize(k);
        return (
          <button
            type="button"
            className="flag"
            disabled={current === null || !id}
            aria-label={
              label +
              " for " +
              id +
              ": " +
              (current === null ? "unknown" : current ? "on" : "off") +
              ", change"
            }
            key={k}
            onClick={() =>
              mutate({
                label: (current ? "Disable " : "Enable ") + label,
                target: id,
                route: "orgs/" + encodeURIComponent(id) + "/flags",
                body: { [k]: !current },
              })
            }
          >
            {current ? <Check size={14} /> : <Flag size={14} />} {label}{" "}
            <b>{current === null ? "Unknown" : current ? "On" : "Off"}</b>
          </button>
        );
      })}
    </div>
  );
}
function rowActions(kind: Section, row: Row, a: Actions) {
  const id = str(row, "id"),
    esc = encodeURIComponent(id);
  if (!id) return null;
  if (kind === "orgs")
    return (
      <InternalLink to={"/orgs/" + esc} navigate={a.navigate} className="textLink">
        Inspect <ChevronRight size={14} />
      </InternalLink>
    );
  if (kind === "agents")
    return (
      <button
        onClick={() =>
          a.mutate({
            label: "Reset breaker",
            target: str(row, "display_name") || id,
            route: "agents/" + esc + "/reset-breaker",
            body: {},
          })
        }
      >
        Reset breaker
      </button>
    );
  if (kind === "waitlist" && ["pending", "requested"].includes(str(row, "status").toLowerCase()))
    return (
      <div className="buttonRow">
        {["approve", "reject"].map((action) => (
          <button
            key={action}
            onClick={() =>
              a.mutate({
                label: humanize(action) + " request",
                target: id,
                route: "waitlist/" + esc + "/" + action,
                body: {},
              })
            }
          >
            {humanize(action)}
          </button>
        ))}
      </div>
    );
  return null;
}
export function Records({
  kind,
  rows,
  actions,
}: {
  kind: Exclude<Section, "overview">;
  rows: Row[];
  actions: Actions;
}) {
  const cols: [string, string][] = kind === "flags" ? [["org_id", "Organization"]] : columns[kind];
  const hasControls = ["orgs", "agents", "waitlist", "flags"].includes(kind);
  return (
    <section className="panel listPanel">
      <div className="panelHead">
        <div>
          <p className="eyebrow">PLATFORM RECORDS</p>
          <h2>
            {kind === "audit"
              ? "Event history"
              : kind === "flags"
                ? "Organization controls"
                : "Current records"}
          </h2>
        </div>
        <div className="buttonRow">
          <span className="softpill">
            {number(rows.length)} {rows.length === 1 ? "record" : "records"}
          </span>
          {kind === "waitlist" && (
            <button onClick={actions.exportCsv}>
              <Download size={14} /> Export CSV
            </button>
          )}
        </div>
      </div>
      {!rows.length ? (
        <div className="empty">
          <ClipboardList size={26} />
          <h3>{emptyCopy[kind]}</h3>
          <p>Refresh to check for updates.</p>
        </div>
      ) : (
        <div role="region" aria-label="Records table" className="tableWrap" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {cols.map(([key, label]) => (
                  <th key={key} scope="col">
                    {label}
                  </th>
                ))}
                {hasControls && <th scope="col">Controls</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={(str(row, "id") || str(row, "org_id")) + "-" + i}>
                  {cols.map(([key]) => (
                    <td key={key}>{display(row, key)}</td>
                  ))}
                  {hasControls && (
                    <td>
                      {kind === "flags" ? (
                        <FlagButtons r={row} mutate={actions.mutate} />
                      ) : (
                        rowActions(kind, row, actions)
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
export function Organization({ row, actions }: { row: Row; actions: Actions }) {
  const id = str(row, "id"),
    locked = bool(row.locked);
  return (
    <section className="panel detail">
      <InternalLink to="/orgs" navigate={actions.navigate} className="textLink">
        ← Organizations
      </InternalLink>
      <h2>{str(row, "name") || "Organization detail"}</h2>
      <p className="mono">{id}</p>
      <div className="detailRow">
        <div>
          <ShieldCheck size={18} />
          <b>Organization access</b>
          <small>{locked === null ? "Unknown" : locked ? "Locked" : "Open"}</small>
        </div>
        <button
          disabled={locked === null || !id}
          onClick={() =>
            actions.mutate({
              label: locked ? "Unlock organization" : "Lock organization",
              target: str(row, "name") || id,
              route: "orgs/" + encodeURIComponent(id) + (locked ? "/unlock" : "/lock"),
              body: {},
            })
          }
        >
          {locked ? "Unlock" : "Lock"} organization
        </button>
      </div>
      <div className="detailRow">
        <div>
          <Flag size={18} />
          <b>Feature flags</b>
        </div>
        <FlagButtons
          r={{ ...(isRow(row.flags) ? row.flags : {}), org_id: id }}
          mutate={actions.mutate}
        />
      </div>
    </section>
  );
}
