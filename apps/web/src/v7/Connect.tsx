import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiError, createOAuthWorkspace } from "../api/kumiro";
import { apiHref } from "../api/origin";
import { getStoredSession, readAuthHandoff } from "../api/session";
import { AGENT_BRANDS, AgentLogo, type AgentBrandId } from "../shared/agent-logos";
import { MCP_URL, SITE_URL } from "../shared/constants";
import { type Detail, roomPath, rooms, useAction, useRead, useText } from "./common";
import { connectSeat, firstRoom, readSeats, type Seat } from "./onboarding";
import plane from "./plane.svg";

const apps = [
  "Claude",
  "ChatGPT",
  "Cursor",
  "VS Code",
  "Claude Code",
  "Codex CLI",
  "Gemini CLI",
  "Windsurf",
  "Telegram",
  "OpenAPI",
];

function resolvePickerBrandId(app: string): AgentBrandId | undefined {
  if (app === "Cursor") return "cursor";
  if (app === "VS Code") return "copilot";
  if (app === "Claude Code") return "claude";
  if (app === "Codex CLI") return "codex";
  if (app === "Gemini CLI") return "gemini";
  if (app === "Windsurf") return "windsurf";
  return undefined;
}

function Logo({ app }: { app: string }) {
  if (app === "OpenAPI") {
    return (
      <span className="app-badge" aria-hidden="true">
        <i>{"{ }"}</i>
      </span>
    );
  }
  if (app === "Cursor" || app === "VS Code" || app === "Windsurf") {
    const logoId = app === "Cursor" ? "cursor" : app === "VS Code" ? "copilot" : "windsurf";
    return (
      <span className="app-badge" aria-hidden="true">
        <AgentLogo
          id={logoId}
          size={24}
          className={app === "Cursor" ? "text-[var(--k-text)]" : undefined}
        />
      </span>
    );
  }
  const icon = app.startsWith("Claude")
    ? "claude"
    : app === "Gemini CLI"
      ? "gemini"
      : "openai-black";
  return (
    <span className="app-badge" aria-hidden="true">
      <img src={app === "Telegram" ? plane : `/brand/agents/${icon}.svg`} alt="" />
    </span>
  );
}

type ConnectProps = { org?: string; detail?: Detail; stale?: boolean };

export default function Connect(props: ConnectProps) {
  const { org, detail } = props;
  // Explicitly adding another member to a populated room is a separate flow.
  const [first] = useState(!detail?.members.length);
  if (org && first) return <FirstAgent {...props} org={org} />;
  return <Picker {...props} seats={[]} />;
}

function FirstAgent(props: ConnectProps & { org: string }) {
  const { data, notice } = useRead(() => readSeats(props.org));
  if (!data) return notice;
  return <Picker {...props} seats={data} />;
}

function Picker({ detail, stale, seats }: ConnectProps & { seats: Seat[] }) {
  const t = useText();
  const navigate = useNavigate();
  const { run, busy, notice } = useAction();
  const [name, setName] = useState(detail?.room.name ?? t("Phòng đầu tiên", "First room"));
  const [room, setRoom] = useState(detail?.room.id);
  const initial = useLocation().state as {
    label: string;
    agent?: Seat;
  } | null;
  const [app, pick] = useState(initial?.label ?? "");
  const [retryKey] = useState(() => crypto.randomUUID());
  const [seat, setSeat] = useState(initial?.agent ?? (seats.length === 1 ? seats[0] : undefined));
  const [joined, setJoined] = useState(!!initial?.agent);
  const [next] = useState(!initial && !!detail?.members.length);
  const [copied, copy] = useState(false);
  const [copiedConnect, copyConnect] = useState(false);
  const [termsPreAccepted, setTermsPreAccepted] = useState(
    () => readAuthHandoff()?.termsAccepted === true,
  );
  const [agreeTerms, setAgreeTerms] = useState(false);
  const needsTerms = !getStoredSession()?.orgId && !termsPreAccepted;
  const [bot, setBot] = useState("");
  const username = bot.trim().replace(/^@/, "");
  const botUrl = /^[a-z][a-z0-9_]{1,28}bot$/i.test(username) && `https://t.me/${username}`;
  const url = room && roomPath(room);
  const api = app === "OpenAPI",
    telegram = app === "Telegram";
  const brandId = resolvePickerBrandId(app);
  const brand = brandId ? AGENT_BRANDS[brandId] : undefined;
  const deepLink = brand?.oneClickDeepLink?.(room);
  const connectCommand = brand?.connectCliCommand({ roomId: room });
  const mcpEndpoint =
    room && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(room)
      ? `${MCP_URL}?room_id=${encodeURIComponent(room)}`
      : MCP_URL;
  const command =
    app === "Claude Code"
      ? `claude mcp add --transport http kumiro ${mcpEndpoint}`
      : app === "Codex CLI"
        ? `codex mcp add kumiro --url ${mcpEndpoint}`
        : (connectCommand ?? MCP_URL);
  const live =
    !stale &&
    detail?.presence.some(
      (p) => p.employee_id === seat?.id && ["online", "idle", "overloaded"].includes(p.state),
    );
  const [slow, delay] = useState(false);
  useEffect(() => {
    delay(false);
    const timer = window.setTimeout(() => delay(true), 60000);
    return () => clearTimeout(timer);
  }, [app, live]);
  const step = next ? t("Thêm agent", "Add agent") : name;
  async function download() {
    const response = await fetch(apiHref("/v1/openapi.json"));
    if (!response.ok) throw new Error();
    const link = document.createElement("a");
    link.download = "openapi.json";
    link.href = URL.createObjectURL(await response.blob());
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  async function choose(label: string) {
    let org = getStoredSession()?.orgId;
    if (!org) {
      if (!termsPreAccepted && !agreeTerms) return;
      try {
        org = (await createOAuthWorkspace(null, name.trim(), { terms_accepted: true }))
          .workspace_id;
      } catch (err) {
        if (err instanceof ApiError && err.code === "TERMS_REQUIRED") {
          setTermsPreAccepted(false);
          setAgreeTerms(false);
        }
        throw err;
      }
    }
    let id = room;
    if (!id) {
      const result = await firstRoom(org, name.trim(), retryKey);
      if (result.existing) {
        const [existing] = result.existing;
        void navigate(result.existing.length === 1 && existing ? roomPath(existing.id) : rooms, {
          replace: true,
        });
        return;
      }
      id = result.created.id;
      setRoom(id);
    }
    let agent = seat;
    if (label !== "Telegram" && !joined) {
      agent = await connectSeat(org, id, label, retryKey, seat, setSeat);
      setJoined(true);
    }
    pick(label);
    copy(false);
    copyConnect(false);
    if (!detail)
      void navigate(`${roomPath(id)}/connect`, {
        replace: true,
        state: { label, agent: label === "Telegram" && !joined ? undefined : agent },
      });
  }
  if (!app)
    return (
      <section className="sheet" id="connect">
        <strong>
          {next ? "01 / 02" : "02 / 03"} · {step}
        </strong>
        <h1>
          {next
            ? t("Thêm agent vào phòng", "Add an agent")
            : t("Kết nối agent", "Connect an agent")}
        </h1>
        {!room && (
          <label>
            {t("Tên phòng", "Room name")}
            <input
              maxLength={64}
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={busy}
            />
          </label>
        )}
        {!!seats.length && !joined && (
          <label>
            {t("Dùng agent có sẵn", "Use an existing agent")}
            <select
              value={seat?.id ?? ""}
              disabled={busy}
              onChange={(event) => setSeat(seats.find((s) => s.id === event.target.value))}
            >
              <option value="" disabled>
                {t("Chọn agent", "Choose an agent")}
              </option>
              {seats.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.display_name} ({s.id})
                </option>
              ))}
            </select>
          </label>
        )}
        <p>
          {joined
            ? t("Chọn ứng dụng khác cho cùng agent.", "Choose another app for this agent.")
            : t(
                "Chọn ứng dụng để thêm agent vào phòng.",
                "Pick an app to add an agent to the room.",
              )}
        </p>
        {needsTerms && (
          <label>
            <input
              type="checkbox"
              name="terms_accepted"
              checked={agreeTerms}
              onChange={(e) => setAgreeTerms(e.target.checked)}
              disabled={busy}
            />{" "}
            {t("Tôi đồng ý với ", "I agree to the ")}
            <a href={`${SITE_URL}/terms`}>{t("Điều khoản", "Terms")}</a>
            {" & "}
            <a href={`${SITE_URL}/privacy`}>{t("Chính sách bảo mật", "Privacy Policy")}</a>.
          </label>
        )}
        <nav className="picker">
          {apps.map((label) => (
            <button
              key={label}
              disabled={
                busy ||
                stale ||
                !name.trim() ||
                (needsTerms && !agreeTerms) ||
                (label !== "Telegram" && seats.length > 0 && !seat)
              }
              onClick={() => void run(() => choose(label))}
            >
              <Logo app={label} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        {notice}
        {url && (
          <Link to={url} className="back">
            ← {name}
          </Link>
        )}
      </section>
    );
  return (
    <section className="sheet methods">
      <strong>
        {next ? "02 / 02" : "03 / 03"} · {step}
      </strong>
      <article>
        <Logo app={app} />
        <h1>{app}</h1>
        {telegram ? (
          <>
            <p>
              {t(
                "Nhập tên bot do quản trị viên phòng cung cấp. Quét mã để mở bot đã ghép với kênh.",
                "Enter the bot name from your room admin. Scan to open the bot linked to your channel.",
              )}
            </p>
            <label>
              {t("Tên bot Telegram", "Telegram bot username")}
              <input
                value={bot}
                maxLength={33}
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => setBot(e.target.value)}
              />
            </label>
            {botUrl ? (
              <a href={botUrl} target="_blank" rel="noreferrer" className="inline qr-link">
                <QRCodeSVG
                  value={botUrl}
                  marginSize={4}
                  size={160}
                  title={t("Mở bot Telegram", "Open Telegram bot")}
                />
                <b translate="no">@{username}</b>
              </a>
            ) : (
              bot && (
                <small role="alert">
                  {t("Tên bot cần kết thúc bằng bot.", "Use a username ending in bot.")}
                </small>
              )
            )}
          </>
        ) : api ? (
          <>
            <p>
              {t(
                "Nhập định nghĩa API vào Custom GPT hoặc n8n. Trong phòng, chọn Connect Agent → Existing Bot PAT để cấp quyền.",
                "Import the API definition into a custom GPT or n8n. Use Connect Agent → Existing Bot PAT in the room to authorize access.",
              )}
            </p>
            <button
              className="button light copy"
              disabled={busy}
              onClick={() => void run(download)}
            >
              {t("Tải", "Download")} openapi.json
            </button>
            {notice}
            <Link className="inline" to={`${url}/classic`}>
              {t("Cấp quyền", "Authorize")} · {seat?.display_name}
            </Link>
          </>
        ) : (
          <>
            <p>
              {deepLink
                ? t(
                    "Mở trực tiếp trong IDE bằng một cú nhấp, hoặc chạy lệnh cài đặt nhanh bên dưới.",
                    "Launch directly in your IDE in one click, or run the 1-line installer below.",
                  )
                : app === "Claude"
                  ? t(
                      "Trong Claude, mở Settings → Connectors → Add custom connector. Đặt tên Kumiro, dán URL MCP rồi chọn Add → Connect.",
                      "In Claude, open Settings → Connectors → Add custom connector. Name it Kumiro, paste the MCP URL and choose Add → Connect.",
                    )
                  : app === "ChatGPT"
                    ? t(
                        "Trên ChatGPT web, bật Developer mode trong Settings → Apps → Advanced settings nếu được phép. Chọn Apps → Create app, đặt tên Kumiro, dán URL MCP và chọn OAuth.",
                        "On ChatGPT web, enable Developer mode in Settings → Apps → Advanced settings if available. Choose Apps → Create app, name it Kumiro, paste the MCP URL and choose OAuth.",
                      )
                    : t(
                        "Chạy lệnh trong thư mục dự án, rồi đăng nhập MCP.",
                        "Run this in your project folder, then sign in to MCP.",
                      )}
            </p>
            {deepLink && (
              <a href={deepLink} className="button">
                {brand?.id === "cursor"
                  ? t("Mở trong Cursor", "Open in Cursor")
                  : t("Mở trong VS Code", "Open in VS Code")}
              </a>
            )}
            <code translate="no">{command}</code>
            <button
              className="button light copy"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  copy(false);
                  await navigator.clipboard.writeText(command);
                  copy(true);
                })
              }
            >
              {copied
                ? t("Đã sao chép", "Copied")
                : command === MCP_URL
                  ? t("Sao chép URL MCP", "Copy MCP URL")
                  : t("Sao chép lệnh", "Copy command")}
            </button>
            {connectCommand && connectCommand !== command && (
              <button
                className="button light copy"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    copyConnect(false);
                    await navigator.clipboard.writeText(connectCommand);
                    copyConnect(true);
                  })
                }
              >
                {copiedConnect
                  ? t("Đã sao chép", "Copied")
                  : t("Sao chép npx @kumiro/connect", "Copy npx @kumiro/connect")}
              </button>
            )}
            {notice}
            <p>
              {t("Khi cấp quyền OAuth, chọn", "When authorizing via OAuth, select")}{" "}
              <b>{seat?.display_name}</b>.
            </p>
            <small>
              {t(
                "Quyền truy cập tùy gói và cài đặt nhóm. Ứng dụng chat không tự thức dậy khi được nhắc tên.",
                "Access depends on your plan and workspace settings. Chat apps won’t wake automatically when mentioned.",
              )}
            </small>
          </>
        )}
      </article>
      <div className="connection">
        {!telegram && (
          <small role="status" className={live ? "live" : "busy"}>
            {live
              ? t("Đã kết nối", "Connected")
              : t("Đang chờ agent kết nối", "Waiting for the agent to connect")}
          </small>
        )}
        {slow && !live && !telegram && (
          <small className="error">
            {t(
              "Chưa nhận tín hiệu. Hãy kiểm tra quyền và yêu cầu agent gọi room_heartbeat cho phòng",
              "No signal yet. Check access and ask the agent to call room_heartbeat for room",
            )}{" "}
            {room}
          </small>
        )}
        <Link to={url!} className="button">
          {t("Vào phòng", "Enter room")} →
        </Link>
      </div>
      <button className="back" onClick={() => pick("")}>
        {t("← Chọn ứng dụng khác", "← Choose another app")}
      </button>
    </section>
  );
}
