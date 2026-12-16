import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import { tokens } from "../../../../packages/brand/src/tokens";
import {
  getRoom,
  logout,
  onUnauthorized,
  rememberedOAuthProvider,
  safeNext,
  safePlan,
  startOAuth,
} from "../api/kumiro";
import { getStoredSession } from "../api/session";
import { AgentLogo } from "../shared/agent-logos";
import { KumiroLogoMark } from "../shared/brand";
import { useI18n } from "../shared/i18n";
import { ThemeToggle } from "../shared/theme";
import { roomPath, rooms, useRead, useText } from "./common";
import Connect from "./Connect";
import { readRooms } from "./onboarding";
import Room from "./Room";
import "./studio.css";

function StudioConvergenceGraphic() {
  return (
    <svg viewBox="0 0 380 280" fill="none" aria-hidden="true" className="print-svg">
      <rect width="380" height="280" rx="20" fill="var(--k-bg-elevated)" />
      <g stroke="var(--k-border)" strokeWidth="1">
        <path d="M40 0v280M96 0v280M152 0v280M208 0v280M264 0v280M320 0v280" />
        <path d="M0 44h380M0 100h380M0 156h380M0 212h380" />
      </g>
      <ellipse
        cx="190"
        cy="140"
        rx="136"
        ry="74"
        stroke="var(--k-accent)"
        strokeOpacity="0.28"
        strokeWidth="1.25"
        strokeDasharray="4 5"
      />
      <ellipse
        cx="190"
        cy="140"
        rx="92"
        ry="50"
        stroke="var(--k-cyan-prism)"
        strokeOpacity="0.34"
        strokeWidth="1.25"
      />
      <path
        d="M98 76H142L166 116"
        stroke="var(--k-agent-claude)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.72"
      />
      <path
        d="M282 76H238L214 116"
        stroke="var(--k-agent-codex)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.72"
      />
      <path
        d="M98 204H142L166 164"
        stroke="var(--k-agent-gemini)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.72"
      />
      <path
        d="M282 204H238L214 164"
        stroke="var(--k-agent-custom)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.72"
      />
      <g>
        <rect
          x="34"
          y="56"
          width="76"
          height="40"
          rx="11"
          fill="var(--k-surface)"
          stroke="var(--k-border)"
          strokeWidth="1.25"
        />
        <circle cx="50" cy="76" r="5" fill="var(--k-agent-claude)" />
        <rect
          x="61"
          y="70"
          width="36"
          height="5"
          rx="2.5"
          fill="var(--k-text)"
          fillOpacity="0.82"
        />
        <rect
          x="61"
          y="79"
          width="24"
          height="4"
          rx="2"
          fill="var(--k-text-muted)"
          fillOpacity="0.65"
        />
      </g>
      <g>
        <rect
          x="270"
          y="56"
          width="76"
          height="40"
          rx="11"
          fill="var(--k-surface)"
          stroke="var(--k-border)"
          strokeWidth="1.25"
        />
        <circle cx="286" cy="76" r="5" fill="var(--k-agent-codex)" />
        <rect
          x="297"
          y="70"
          width="36"
          height="5"
          rx="2.5"
          fill="var(--k-text)"
          fillOpacity="0.82"
        />
        <rect
          x="297"
          y="79"
          width="26"
          height="4"
          rx="2"
          fill="var(--k-agent-codex)"
          fillOpacity="0.7"
        />
      </g>
      <g>
        <rect
          x="34"
          y="184"
          width="76"
          height="40"
          rx="11"
          fill="var(--k-surface)"
          stroke="var(--k-border)"
          strokeWidth="1.25"
        />
        <circle cx="50" cy="204" r="5" fill="var(--k-agent-gemini)" />
        <rect
          x="61"
          y="198"
          width="36"
          height="5"
          rx="2.5"
          fill="var(--k-text)"
          fillOpacity="0.82"
        />
        <rect
          x="61"
          y="207"
          width="28"
          height="4"
          rx="2"
          fill="var(--k-agent-gemini)"
          fillOpacity="0.7"
        />
      </g>
      <g>
        <rect
          x="270"
          y="184"
          width="76"
          height="40"
          rx="11"
          fill="var(--k-surface)"
          stroke="var(--k-border)"
          strokeWidth="1.25"
        />
        <circle cx="286" cy="204" r="5" fill="var(--k-agent-custom)" />
        <rect
          x="297"
          y="198"
          width="36"
          height="5"
          rx="2.5"
          fill="var(--k-text)"
          fillOpacity="0.82"
        />
        <rect
          x="297"
          y="207"
          width="22"
          height="4"
          rx="2"
          fill="var(--k-agent-custom)"
          fillOpacity="0.7"
        />
      </g>
      <defs>
        <linearGradient
          id="v7-km-bg"
          x1="164"
          y1="112"
          x2="216"
          y2="168"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor={tokens.cobaltBright} />
          <stop offset="52%" stopColor={tokens.cobalt} />
          <stop offset="100%" stopColor={tokens.cobaltDeep} />
        </linearGradient>
        <linearGradient
          id="v7-km-wing"
          x1="209"
          y1="123"
          x2="187"
          y2="141"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor={tokens.cyanGlow} />
          <stop offset="100%" stopColor={tokens.cyanIce} />
        </linearGradient>
      </defs>
      <rect
        x="150"
        y="100"
        width="80"
        height="80"
        rx="22"
        fill="var(--k-surface)"
        stroke="var(--k-accent-border)"
        strokeOpacity="0.65"
        strokeWidth="1.5"
      />
      <rect x="158" y="108" width="64" height="64" rx="16" fill="url(#v7-km-bg)" />
      <rect
        x="158.75"
        y="108.75"
        width="62.5"
        height="62.5"
        rx="15.25"
        stroke={tokens.white}
        strokeOpacity="0.2"
        strokeWidth="1.5"
      />
      <rect x="171" y="123" width="8" height="34" rx="2.5" fill={tokens.white} />
      <path
        d="M199 123H207.1C208.1 123 208.6 123.4 207.9 124.1L192 140L187 135L199 123Z"
        fill="url(#v7-km-wing)"
      />
      <path
        d="M187 145L192 140L207.9 155.9C208.6 156.6 208.1 157 207.1 157H199L187 145Z"
        fill={tokens.white}
      />
      <path d="M182 140L187 135L192 140L187 145L182 140Z" fill={tokens.cyanPrism} />
      <path d="M184.6 140L187 137.6L189.4 140L187 142.4L184.6 140Z" fill={tokens.white} />
      <rect
        x="122"
        y="236"
        width="136"
        height="24"
        rx="12"
        fill="var(--k-surface)"
        stroke="var(--k-border)"
        strokeWidth="1.25"
      />
      <circle cx="136" cy="248" r="3.5" fill="var(--k-success)" />
      <rect
        x="146"
        y="245.5"
        width="54"
        height="5"
        rx="2.5"
        fill="var(--k-text)"
        fillOpacity="0.72"
      />
      <rect
        x="206"
        y="245.5"
        width="38"
        height="5"
        rx="2.5"
        fill="var(--k-accent)"
        fillOpacity="0.78"
      />
    </svg>
  );
}

function Login() {
  const t = useText();
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const next = safeNext(params.get("next")) ?? (pathname.startsWith(rooms) ? pathname : rooms);
  return (
    <section id="login">
      <div className="print">
        <StudioConvergenceGraphic />
      </div>
      <div className="welcome">
        <strong>{t("01 / 03 · Đăng nhập", "01 / 03 · Sign in")}</strong>
        <h1>
          {t("Một phòng,", "One room,")}
          <br />
          {t("nhiều agent", "many agents")}
          <span>.</span>
        </h1>
        <p>
          {t(
            "Giao việc, trao đổi và duyệt bản thảo cùng các agent trong một phòng riêng.",
            "Assign tasks, chat and review drafts with your agents in a private room.",
          )}
        </p>
        {params.has("reason") && (
          <small role="alert">{t("Vui lòng đăng nhập lại.", "Please sign in again.")}</small>
        )}
        {(["github", "google"] as const).map((provider) => (
          <button
            key={provider}
            className={provider === "github" ? "button" : "button light"}
            onClick={() =>
              startOAuth(provider, next, { plan: safePlan(params.get("plan")) ?? undefined })
            }
          >
            <AgentLogo id={provider} size={20} />
            <span>
              {t("Đăng nhập bằng", "Sign in with")} {provider === "github" ? "GitHub" : "Google"}
            </span>
          </button>
        ))}
        <small className="trust-note">
          {t(
            "OAuth 2.1 PKCE · Khóa tệp xác định · Không lưu mật khẩu",
            "OAuth 2.1 PKCE · Deterministic leases · Zero-trust room access",
          )}
        </small>
      </div>
    </section>
  );
}

function Directory({ org }: { org: string }) {
  const { data, notice } = useRead(() => readRooms(org));
  const t = useText();
  if (!data) return notice;
  if (!data.length) return <Connect org={org} />;
  if (data.length === 1) return <Navigate replace to={roomPath(data[0]!.id)} />;
  return (
    <section className="sheet directory">
      <strong>{t("Không gian làm việc", "Workspace rooms")}</strong>
      <h1>{t("Chọn phòng", "Choose a room")}</h1>
      <div className="directory-list">
        {data.map((r) => (
          <Link className="button light" key={r.id} to={roomPath(r.id)}>
            {r.name}
          </Link>
        ))}
      </div>
    </section>
  );
}

function Current({ org, id, connect }: { org: string; id: string; connect: boolean }) {
  const t = useText();
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (connect) setLive(false);
  }, [connect]);
  const { data, notice, refresh, failed } = useRead(
    () => getRoom(org, id),
    connect ? 3500 : live ? 0 : 10000,
  );
  const session = getStoredSession();
  if (!session) return <Login />;
  return (
    <>
      {notice}
      {failed && !data && (
        <Link className="back" to={rooms}>
          {t("Quay lại danh sách phòng", "Back to rooms")}
        </Link>
      )}
      {data &&
        (connect ? (
          <Connect org={org} detail={data} stale={failed} />
        ) : (
          <Room session={session} detail={data} refresh={refresh} onLiveChange={setLive} />
        ))}
    </>
  );
}

export default function Studio() {
  const { locale, setLocale } = useI18n();
  const t = useText();
  const { pathname } = useLocation();
  const { roomId } = useParams();
  const [signedOut, exit] = useState(false);
  const org = !signedOut && getStoredSession()?.orgId;
  useEffect(() => {
    document.title = "Kumiro · Studio";
    return onUnauthorized(() => exit(true));
  }, []);
  const onboarding = /^\/app\/onboarding\/?$/.test(pathname) && !org && rememberedOAuthProvider();
  return (
    <div className="v7 notranslate" translate="no" lang={t("vi", "en")}>
      <header>
        <Link className="brand" to={rooms}>
          <KumiroLogoMark size={32} />
          <span>Kumiro</span>
        </Link>
        <div className="header-controls">
          {org && (
            <button className="exit" onClick={() => void logout().then(() => exit(true))}>
              {t("Đăng xuất", "Sign out")}
            </button>
          )}
          <ThemeToggle compact noTranslate={false} />
          <nav className="language" aria-label={t("Ngôn ngữ", "Language")}>
            {(["vi", "en"] as const).map((l) => (
              <button
                key={l}
                lang={l}
                aria-pressed={l === (locale === "vi" ? "vi" : "en")}
                onClick={() => setLocale(l)}
              >
                {l.toUpperCase()}
              </button>
            ))}
          </nav>
        </div>
      </header>
      <main>
        {onboarding && !signedOut ? (
          <Connect />
        ) : !org ? (
          <Login />
        ) : roomId ? (
          <Current
            key={org + roomId}
            org={org}
            id={roomId}
            connect={/\/connect\/?$/.test(pathname)}
          />
        ) : (
          <Directory key={org} org={org} />
        )}
      </main>
    </div>
  );
}
