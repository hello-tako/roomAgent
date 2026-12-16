import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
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
import { roomPath, rooms, useRead, useText } from "./common";
import Connect from "./Connect";
import { readRooms } from "./onboarding";
import print from "./print.svg";
import Room from "./Room";
import "./studio.css";

function Login() {
  const t = useText();
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const next = safeNext(params.get("next")) ?? (pathname.startsWith(rooms) ? pathname : rooms);
  return (
    <section id="login">
      <div className="print">
        <img src={print} alt="" />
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
        {org && (
          <button className="exit" onClick={() => void logout().then(() => exit(true))}>
            {t("Đăng xuất", "Sign out")}
          </button>
        )}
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
