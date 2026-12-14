import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import {
  getRoom,
  listRooms,
  logout,
  onUnauthorized,
  rememberedOAuthProvider,
  safeNext,
  safePlan,
  startOAuth,
} from "../api/kumiro";
import { getStoredSession } from "../api/session";
import { AgentLogo } from "../shared/agent-logos";
import { useI18n } from "../shared/i18n";
import { roomPath, rooms, useRead, useText } from "./common";
import Connect from "./Connect";
import Room from "./Room";
import print from "./print.svg";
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
      </div>
    </section>
  );
}

function Directory({ org }: { org: string }) {
  const { data, notice } = useRead(() => listRooms(org));
  const t = useText();
  if (!data) return notice;
  if (!data.items.length) return <Connect />;
  if (data.items.length === 1) return <Navigate replace to={roomPath(data.items[0]!.id)} />;
  return (
    <section className="sheet">
      <h1>{t("Chọn phòng", "Choose a room")}</h1>
      {data.items.map((r) => (
        <Link className="button light" key={r.id} to={roomPath(r.id)}>
          {r.name}
        </Link>
      ))}
    </section>
  );
}

function Current({ org, id, connect }: { org: string; id: string; connect: boolean }) {
  const { data, notice, refresh, failed } = useRead(() => getRoom(org, id), connect ? 3500 : 10000);
  const session = getStoredSession();
  if (!session) return <Login />;
  return (
    <>
      {notice}
      {data &&
        (connect ? (
          <Connect detail={data} stale={failed} />
        ) : (
          <Room session={session} detail={data} refresh={refresh} />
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
  const onboarding = pathname === "/app/onboarding" && (org || rememberedOAuthProvider());
  return (
    <div className="v7" translate="no" lang={t("vi", "en")}>
      <header>
        <Link className="brand" to={rooms}>
          <img src="/brand/icon.svg" width="36" alt="" />
          Kumiro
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
          <Directory org={org} />
        )}
      </main>
    </div>
  );
}
