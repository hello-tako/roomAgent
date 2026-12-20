import { AlertBanner, Button } from "@ai-company/ui";
import * as I from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import * as api from "../api/kumiro";
import * as sess from "../api/session";
import { AgentLogo } from "../shared/agent-logos";
import { KumiroWordmark } from "../shared/brand";
import * as cfg from "../shared/constants";
import { LanguageSwitcher, useI18n } from "../shared/i18n";
import { ThemeToggle } from "../shared/theme";
import { Badge, useToast } from "../shared/ui";
import { AGENT_UI as C, pick } from "./agents/agent-catalog";
import { AgentInput } from "./agents/ConnectAgentDetail";
import { UniversalConnectAgentModal } from "./agents/UniversalConnectAgentModal";

type Step = 1 | 2 | 3 | 4;
type Pid = "personal" | "coding" | "creator" | "ops";
type Agent = { id: string; display_name: string };
type Prog = {
  orgId: string;
  step: Step;
  workspaceName?: string;
  purpose?: Pid;
  roomId?: string | null;
  roomName?: string;
  connectedAgents?: Agent[];
};
const KEY = "kumiro.onboarding.v1";
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
const INST_RE = /^[1-9]\d{0,18}$/;
const PAID_RE = /^(?:pro|team)_/;
const EXT = { target: "_blank", rel: "noopener noreferrer" } as const;
const ARROWS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
const PIDS: readonly Pid[] = ["personal", "coding", "creator", "ops"];
const ICONS = [I.Bot, I.Code2, I.PenTool, I.Headset] as const;
const ROOMS: Record<Pid, readonly [string, string, string]> = {
  personal: ["daily-assistants", "research-notes", "inbox-triage"],
  coding: ["dev-core", "web-app", "release-ops"],
  creator: ["content-studio", "script-drafts", "launch-media"],
  ops: ["ops-desk", "support-queue", "weekly-sync"],
};
const ALL_ROOMS = new Set<string>(Object.values(ROOMS).flat());
const SF = { surface: true, mono: true } as const;
const RM_EX = { maxLength: 80, mono: true } as const;
const REPO_EX = { ...SF, placeholder: "org/repo" } as const;
const INST_EX = { ...SF, inputMode: "numeric", placeholder: "12345678" } as const;
const TX = {
  t: "Workspace setup — Kumiro||Thiết lập workspace — Kumiro||ワークスペース設定 — Kumiro",
  pr: "Onboarding progress||Tiến trình thiết lập||オンボーディングの進捗",
  st1: "Workspace||Workspace||ワークスペース",
  st2: "First room||Phòng đầu tiên||最初のルーム",
  st3: "Add agent||Thêm agent||エージェント",
  st4: "Ready||Sẵn sàng||準備完了",
  s1: "Name your workspace and pick how you plan to use it.||Đặt tên workspace và chọn mục đích sử dụng chính.||ワークスペース名を入力し、主な用途を選択してください。",
  ph: "My Workspace||Workspace của tôi||マイワークスペース",
  pq: "What will you use Kumiro for?||Bạn sẽ dùng Kumiro cho việc gì?||Kumiro の主な用途は？",
  p0: "Personal assistants||Trợ lý cá nhân||パーソナルアシスタント",
  p1: "Coding||Lập trình||コーディング",
  p2: "Creator||Sáng tạo||クリエイター",
  p3: "Ops & Support||Vận hành & Hỗ trợ||運用・サポート",
  an: "and||và||と",
  ew: "Enter a workspace name (at least 2 characters).||Nhập tên workspace (tối thiểu 2 ký tự).||ワークスペース名を2文字以上で入力してください。",
  et: "Accept the Terms of Service and Privacy Policy to continue.||Đồng ý với Điều khoản dịch vụ và Chính sách quyền riêng tư để tiếp tục.||続行するには利用規約とプライバシーポリシーに同意してください。",
  ex: "Your sign-in expired. Sign in again to continue.||Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại để tiếp tục.||サインインの有効期限が切れました。再度サインインしてください。",
  ef: "Could not create the workspace.||Không thể tạo workspace.||ワークスペースを作成できませんでした。",
  er: "Could not create the room.||Không thể tạo phòng.||ルームを作成できませんでした。",
  s2: "Rooms keep messages, tasks, and agents organized.||Mỗi phòng gom hội thoại, công việc và agent cùng một nơi.||ルームごとにメッセージ、タスク、エージェントをまとめられます。",
  sg: "Suggested names||Gợi ý tên phòng||おすすめのルーム名",
  s3t: "Add your first agent||Thêm agent đầu tiên||最初のエージェントを追加",
  s3: "Connect an existing assistant or runner into this room.||Kết nối trợ lý sẵn có hoặc runner vào phòng này.||既存のアシスタントやランナーをこのルームに接続します。",
  sk: "Skip this step||Bỏ qua bước này||このステップをスキップ",
  s4t: "Your workspace is ready||Workspace đã sẵn sàng||ワークスペースの準備完了",
  s4: "Review your setup below, then jump right in.||Kiểm tra nhanh thiết lập bên dưới rồi bắt đầu ngay.||設定内容を確認して、すぐに始めましょう。",
  ag: "Connected agents||Agent đã kết nối||接続済みエージェント",
  na: "None yet — add one anytime in your room.||Chưa có — thêm bất cứ lúc nào trong phòng.||まだありません — ルーム内でいつでも追加できます。",
  op: "Optional||Tuỳ chọn||任意",
  gd: "Link a repository to review PRs and checks in Kumiro.||Liên kết kho mã để duyệt PR và kiểm tra ngay trong Kumiro.||リポジトリを連携して PR とチェックを確認できます。",
  gi: "Install Kumiro GitHub App||Cài đặt Kumiro GitHub App||Kumiro GitHub App をインストール",
  gn: "GitHub App installation link is not configured on this environment yet. You can connect later in Settings or enter an installation ID below.||Liên kết cài đặt GitHub App chưa được cấu hình trên môi trường này. Bạn có thể kết nối sau trong Cài đặt hoặc nhập Installation ID bên dưới.||この環境には GitHub App のインストールリンクがまだ設定されていません。後で設定から連携するか、下のインストール ID を入力してください。",
  cp: "GitHub returned installation ID||GitHub đã trả về installation ID||GitHub からインストール ID が返されました：",
  cs: "Enter owner/repo below and click Link repository.||Nhập owner/repo bên dưới rồi nhấn Liên kết kho mã.||下に owner/repo を入力して「リポジトリを連携」をクリックしてください。",
  mn: "Or enter manually||Hoặc nhập thủ công||または手動で入力",
  rp: "Repository (owner/repo)||Kho mã (owner/repo)||リポジトリ (owner/repo)",
  id: "Installation ID||Installation ID||インストール ID",
  lk: "Link repository||Liên kết kho mã||リポジトリを連携",
  el: "Repository not confirmed. Check the installation ID and app access.||Không xác nhận được kho mã. Hãy kiểm tra installation ID và quyền truy cập của ứng dụng.||リポジトリを確認できませんでした。インストール ID とアプリのアクセス権を確認してください。",
  co: "Continue to checkout||Tiếp tục thanh toán||チェックアウトへ進む",
  ow: "Open workspace||Mở workspace||ワークスペースを開く",
} as const;
const S = {
  pg: "k-mesh-bg flex min-h-screen flex-col overflow-x-clip bg-[var(--k-bg)] px-4 py-4 sm:px-6",
  hd: "mx-auto flex w-full max-w-[1040px] flex-wrap items-center justify-between gap-3",
  nv: "order-3 w-full min-w-0 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface-glass)] p-2 shadow-[var(--k-shadow-xs)] lg:order-2 lg:w-auto lg:max-w-[540px] lg:flex-1",
  bar: "mb-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--k-bg-tonal)]",
  fill: "h-full rounded-full bg-[var(--k-accent)]",
  ol: "m-0 grid list-none grid-cols-2 gap-1.5 p-0 sm:grid-cols-4",
  li: "flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-[var(--k-text-muted)] data-[s=dn]:text-[var(--k-text)] data-[s=on]:bg-[var(--k-accent-soft)] data-[s=on]:text-[var(--k-accent)]",
  dt: "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--k-border-strong)] font-mono text-[10px] font-semibold text-[var(--k-text-muted)] data-[s=dn]:border-0 data-[s=dn]:bg-[var(--k-success-soft)] data-[s=dn]:text-[var(--k-success)] data-[s=on]:border-0 data-[s=on]:bg-[var(--k-accent)] data-[s=on]:text-[var(--k-accent-fg)]",
  mW: "mx-auto my-6 w-full max-w-[920px] flex-1 sm:my-8",
  mN: "mx-auto my-6 w-full max-w-[680px] flex-1 sm:my-8",
  cd: "rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-modal)] sm:p-8",
  dl: "mt-6 grid grid-cols-1 gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 sm:grid-cols-3",
  gh: "mt-5 space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4",
  p: "group flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-left text-[13.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-border-strong)] aria-checked:border-[var(--k-accent)] aria-checked:bg-[var(--k-accent-soft)]",
  ic: "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--k-surface)] text-[var(--k-accent)] group-aria-checked:bg-[var(--k-accent)] group-aria-checked:text-[var(--k-accent-fg)]",
  c: "min-h-[36px] rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1 font-mono text-[12px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent)] aria-pressed:border-[var(--k-accent-border)] aria-pressed:bg-[var(--k-accent-soft)] aria-pressed:font-semibold aria-pressed:text-[var(--k-accent)]",
  tm: "flex items-start gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[12.5px] text-[var(--k-text-secondary)] [&_a]:font-medium [&_a]:text-[var(--k-accent)] [&_a]:hover:underline",
  sk: "min-h-[40px] bg-transparent px-2 py-1 text-[13px] font-medium text-[var(--k-text-muted)] underline-offset-4 hover:text-[var(--k-text)] hover:underline",
  tg: "inline-flex items-center gap-1 bg-transparent p-0 text-[12.5px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-accent)]",
  nt: "m-0 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-text-muted)]",
  ft: "mt-8 flex flex-wrap items-center justify-between gap-3",
  g2: "mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2",
  h1: "m-0 text-[24px] font-semibold tracking-[-0.03em] text-[var(--k-text)]",
  sub: "mt-1.5 mb-0 text-[14px] text-[var(--k-text-muted)]",
  ht: "mt-1.5 mb-0 text-[11.5px] text-[var(--k-text-muted)]",
  dd: "m-0 mt-1 truncate text-[14px] font-semibold text-[var(--k-text)]",
  ok: "m-0 mt-1 text-[13px] text-[var(--k-text-secondary)] data-[ok=true]:font-semibold data-[ok=true]:text-[var(--k-success)]",
  cb: "mt-0.5 h-4 w-4 shrink-0 accent-[var(--k-accent)]",
  row: "flex flex-wrap items-center gap-2 font-medium",
  btw: "flex flex-wrap items-center justify-between gap-2",
  ctl: "order-2 flex shrink-0 items-center gap-2 lg:order-3",
  okBar: `mt-4 ${C.savedBar}`,
} as const;

const isApi = (e: unknown): e is api.ApiError => e instanceof api.ApiError;
const isAgent = (v: unknown): v is Agent =>
  typeof (v as Agent)?.id === "string" && typeof (v as Agent)?.display_name === "string";
const fld = (id: string, label: string, value: string, onVal: (v: string) => void, ex?: object) => (
  <AgentInput id={id} type="text" label={label} value={value} onVal={onVal} {...ex} />
);
function slugify(v: string): string {
  const a = v.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const b = a.replace(/đ/gi, "d").toLowerCase();
  return b.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
function carryQs(plan: string, seats: number | null | undefined, ref: string): string {
  const qs = new URLSearchParams();
  if (plan) qs.set("plan", plan);
  if (seats !== null && seats !== undefined) qs.set("seats", String(seats));
  if (ref) qs.set("ref", ref);
  return qs.toString() ? `?${qs.toString()}` : "";
}
function storeProg(orgId: string, next?: Prog | null): Prog | null {
  try {
    const ss = window.sessionStorage;
    if (next === null) ss.removeItem(KEY);
    else if (next) ss.setItem(KEY, JSON.stringify(next));
    else {
      const p = JSON.parse(ss.getItem(KEY) ?? "null") as Prog | null;
      return p?.orgId === orgId ? p : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function OnboardingPage() {
  const { locale, t } = useI18n();
  const to = t.onboarding;
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const L = (k: keyof typeof TX) => pick(TX[k], locale);
  const [init] = useState(() => {
    const h = sess.readAuthHandoff();
    return {
      plan: api.safePlan(params.get("plan")) ?? api.safePlan(h?.plan) ?? "",
      seats: api.safeSeats(params.get("seats")) ?? api.safeSeats(h?.seats),
      ref: api.safeRef(params.get("ref")) ?? api.safeRef(h?.ref) ?? sess.readReferralCode() ?? "",
    };
  });
  const plan = api.safePlan(params.get("plan")) ?? init.plan;
  const seats = api.safeSeats(params.get("seats")) ?? init.seats;
  const ref = api.safeRef(params.get("ref")) ?? (init.ref || sess.readReferralCode() || "");
  const raw = (params.get("installation_id") ?? "").trim();
  const cbId = INST_RE.test(raw) ? raw : "";
  const [step, setStep] = useState<Step>(1);
  const [ws, setWs] = useState("");
  const [purpose, setPurpose] = useState<Pid>("personal");
  const [termsPre, setTermsPre] = useState(() => sess.readAuthHandoff()?.termsAccepted === true);
  const [agree, setAgree] = useState(false);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [room, setRoom] = useState<string>(ROOMS.personal[0]);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [gh, setGh] = useState(() => ({ repo: "", inst: cbId, open: Boolean(cbId), linked: "" }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const savedName = useRef("");
  const createdRoom = useRef<{ id: string; name: string } | null>(null);
  useEffect(() => {
    if (ref) sess.rememberReferralCode(ref);
    document.title = pick(TX.t, locale);
  }, [ref, locale]);
  useEffect(() => {
    if (cbId) setGh((g) => ({ ...g, inst: cbId, open: true }));
  }, [cbId]);
  useEffect(() => {
    let off = false;
    void api.getSession().then((s) => {
      if (off) return;
      if (!s) {
        const dest = `${cfg.CONSOLE_URL}/${cfg.isSignupEnabled() ? "signup" : "login"}${carryQs(plan, seats, ref)}`;
        if (!api.rememberedOAuthProvider()) void navigate(dest, { replace: true });
        return;
      }
      const id = s.activeWorkspaceId;
      const nm = s.workspaces.find((w) => w.id === id)?.name ?? s.workspaces[0]?.name ?? "";
      savedName.current = nm;
      setOrgId(id);
      setWs((c) => c || nm);
      const sv = storeProg(id);
      const sp = sv?.purpose && PIDS.includes(sv.purpose) ? sv.purpose : undefined;
      if (sp) setPurpose(sp);
      if (sv?.roomName || sp) setRoom(sv?.roomName || ROOMS[sp!][0]);
      if (sv?.roomId) {
        setRoomId(sv.roomId);
        if (sv.roomName) createdRoom.current = { id: sv.roomId, name: sv.roomName };
      }
      if (Array.isArray(sv?.connectedAgents)) setAgents(sv.connectedAgents.filter(isAgent));
      setStep((c) => (cbId ? 4 : c !== 1 ? c : sv && sv.step >= 2 && sv.step <= 4 ? sv.step : 2));
    });
    return () => {
      off = true;
    };
  }, [navigate, plan, seats, ref, cbId]);
  useEffect(() => {
    if (!orgId) return;
    const rn = roomId && createdRoom.current?.id === roomId ? createdRoom.current.name : room;
    storeProg(orgId, {
      orgId,
      step,
      workspaceName: ws,
      purpose,
      roomId,
      roomName: rn,
      connectedAgents: agents,
    });
  }, [orgId, step, ws, purpose, roomId, room, agents]);

  const set0 =
    <T,>(fn: (v: T) => void) =>
    (v: T) => {
      fn(v);
      setErr(null);
    };
  const [go, setWs0, setRm0] = [set0(setStep), set0(setWs), set0(setRoom)];
  const onAgree = (e: { target: { checked: boolean } }) => set0(setAgree)(e.target.checked);
  const pickP = (p: Pid) => {
    setPurpose(p);
    if (!roomId && (!room.trim() || ALL_ROOMS.has(room.trim()))) setRoom(ROOMS[p][0]);
  };
  const onPKey = (e: KeyboardEvent) => {
    const d = ARROWS[e.key];
    if (!d) return;
    e.preventDefault();
    pickP(PIDS[(PIDS.indexOf(purpose) + d + 4) % 4]!);
  };
  const run = async (fn: () => Promise<void>, onFail: (e: unknown) => void) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      onFail(e);
    } finally {
      setBusy(false);
    }
  };
  const onSignOut = () => {
    storeProg("", null);
    void run(api.logout, sess.clearSession).then(
      () => void navigate(`${cfg.CONSOLE_URL}/login`, { replace: true }),
    );
  };
  const onStep1 = () => {
    const name = ws.trim();
    if (name.length < 2) return setErr(L("ew"));
    if (!orgId && !termsPre && !agree) return setErr(L("et"));
    const fail = (e: unknown) => {
      if (isApi(e) && e.code === "TERMS_REQUIRED") {
        setTermsPre(false);
        setAgree(false);
        return setErr(L("et"));
      }
      const exp = isApi(e) && e.status === 401 && !orgId;
      setErr(exp ? `${L("ex")} (${e.code})` : api.errorText(e, L("ef")));
    };
    void run(async () => {
      if (orgId) {
        const s = savedName.current ? null : await api.getSession();
        const cur = savedName.current || s?.workspaces.find((w) => w.id === orgId)?.name;
        if (cur !== name) await api.updateWorkspaceProfile(orgId, name, "");
      } else {
        const res = await api.createOAuthWorkspace(null, name, { terms_accepted: true });
        setOrgId(res.workspace_id);
      }
      savedName.current = name;
      setStep(2);
    }, fail);
  };
  const onStep2 = () => {
    if (!orgId) return;
    const name = room.trim() || ROOMS[purpose][0];
    const cr = createdRoom.current;
    if (roomId && cr?.id === roomId && cr.name === name) return go(3);
    void run(
      async () => {
        const res = await api.createRoom(orgId, name);
        createdRoom.current = { id: res.id, name };
        setRoomId(res.id);
        setRoom(name);
        setAgents([]);
        setStep(3);
      },
      (e) => setErr(api.errorText(e, L("er"))),
    );
  };
  const onConnected = useCallback(
    (emp: Agent) => {
      setAgents((prev) => (prev.some((a) => a.id === emp.id) ? prev : [...prev, emp]));
      pushToast({ tone: "success", title: to.agentConnected, description: emp.display_name });
    },
    [pushToast, to.agentConnected],
  );
  const [ghRepo, ghInst, ghUrl] = [gh.repo.trim(), gh.inst.trim(), cfg.GITHUB_APP_INSTALL_URL];
  const canLink = !busy && Boolean(orgId) && REPO_RE.test(ghRepo) && INST_RE.test(ghInst);
  const onGhRepo = (v: string) => setGh((g) => ({ ...g, repo: v }));
  const onGhInst = (v: string) => setGh((g) => ({ ...g, inst: v.replace(/\D/g, "") }));
  const onGhTog = () => setGh((g) => ({ ...g, open: !g.open }));
  const onLink = () => {
    if (!canLink || !orgId) return;
    void run(
      async () => {
        await api.linkRepo(orgId, ghInst, ghRepo);
        setGh((g) => ({ ...g, linked: ghRepo }));
        pushToast({ tone: "success", title: to.githubConnected, description: ghRepo });
      },
      (e) => setErr(`${isApi(e) ? `[${e.code}] ` : ""}${L("el")}`),
    );
  };
  const paid = PAID_RE.test(plan);
  const onFinish = () => {
    storeProg("", null);
    const sub = roomId ? `/rooms/${encodeURIComponent(roomId)}` : "/overview";
    const path = paid ? `/checkout${carryQs(plan, seats, ref)}` : sub;
    void navigate(cfg.CONSOLE_URL + path, { replace: true });
  };
  const [hasAg, needTerms, outLbl] = [agents.length > 0, !orgId && !termsPre, t.console.signOut];
  const agText = hasAg
    ? `${agents.length} (${agents.map((a) => a.display_name).join(", ")})`
    : L("na");
  const nextLbl = step === 4 ? (paid ? L("co") : roomId ? to.finish : L("ow")) : to.continue;
  const hTitle = [to.step1Title, to.step2Title, L("s3t"), L("s4t")][step - 1];
  const wsEx = { maxLength: 80, placeholder: L("ph") };
  const onSkip = () => go(4);
  const onNext = step === 1 ? onStep1 : step === 2 ? onStep2 : step === 3 ? onSkip : onFinish;
  const nextOff = (step === 1 && needTerms && !agree) || (step === 3 && !hasAg);
  const nextVar = step === 3 && !hasAg ? "secondary" : "primary";
  const nextIco = step === 4 ? <I.Sparkles size={16} /> : <I.ArrowRight size={16} />;
  const ext = (p: string, s: string) => (
    <a href={cfg.SITE_URL + p} {...EXT}>
      {s}
    </a>
  );
  const stepLi = (n: Step) => {
    const st = n === step ? "on" : n < step ? "dn" : "off";
    return (
      <li key={n} data-s={st} aria-current={st === "on" ? "step" : undefined} className={S.li}>
        <span data-s={st} className={S.dt}>
          {st === "dn" ? <I.Check size={12} /> : n}
        </span>
        <span className="truncate">{L(`st${n}`)}</span>
      </li>
    );
  };
  const pCard = (id: Pid, i: number) => {
    const [Ic, k] = [ICONS[i]!, i as 0 | 1 | 2 | 3];
    return (
      <button
        key={id}
        id={`p-${id}`}
        type="button"
        role="radio"
        aria-checked={purpose === id}
        onClick={() => pickP(id)}
        className={S.p}
      >
        <span className={S.ic}>
          <Ic size={16} />
        </span>
        <span className="min-w-0 truncate">{L(`p${k}`)}</span>
      </button>
    );
  };
  const chip = (rm: string) => (
    <button
      key={rm}
      type="button"
      aria-pressed={room.trim() === rm}
      onClick={() => setRm0(rm)}
      className={S.c}
    >
      #{rm}
    </button>
  );
  const ghCard = orgId && (purpose === "coding" || Boolean(cbId)) && (
    <section data-testid="onboarding-github-card" className={S.gh}>
      <div className={S.btw}>
        <span className={S.row}>
          <AgentLogo id="github" size={18} />
          {to.connectGithub}
        </span>
        <Badge tone="neutral">{L("op")}</Badge>
      </div>
      <p className={S.sub}>{L("gd")}</p>
      {gh.linked ? (
        <AlertBanner tone="success" title={`${to.githubConnected}: ${gh.linked}`} />
      ) : (
        <>
          {ghUrl ? (
            <a href={ghUrl} {...EXT} className={C.btnPri}>
              {L("gi")} <I.ExternalLink size={14} />
            </a>
          ) : (
            <p className={S.nt}>{L("gn")}</p>
          )}
          {cbId && (
            <AlertBanner tone="info">
              {L("cp")} <strong>{cbId}</strong>. {L("cs")}
            </AlertBanner>
          )}
          <button type="button" aria-expanded={gh.open} onClick={onGhTog} className={S.tg}>
            {gh.open ? <I.ChevronDown size={14} /> : <I.ChevronRight size={14} />}
            {L("mn")}
          </button>
          {gh.open && (
            <div className="space-y-3">
              {fld("onb-github-repo", L("rp"), gh.repo, onGhRepo, REPO_EX)}
              {fld("onb-github-installation-id", L("id"), gh.inst, onGhInst, INST_EX)}
              <Button fullWidth loading={busy} disabled={!canLink} onClick={onLink}>
                {L("lk")}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
  const s1 = (
    <div className="mt-6 space-y-5">
      <div>
        {fld("onb-workspace-name", to.workspaceName, ws, setWs0, wsEx)}
        <p className={S.ht}>
          {to.workspaceSlug}: <code id="onb-slug">{slugify(ws) || "workspace"}</code>
        </p>
      </div>
      <div>
        <span id="onb-pl" className={C.label}>
          {L("pq")}
        </span>
        <div role="radiogroup" aria-labelledby="onb-pl" onKeyDown={onPKey} className={S.g2}>
          {PIDS.map(pCard)}
        </div>
      </div>
      {needTerms && (
        <label className={S.tm}>
          <input
            type="checkbox"
            name="terms_accepted"
            data-testid="onboarding-terms-checkbox"
            checked={agree}
            onChange={onAgree}
            className={S.cb}
          />
          <span>
            {t.auth.oauthTermsPrefix} {ext("/terms", t.auth.termsLink)} {L("an")}{" "}
            {ext("/privacy", t.auth.privacyLink)}.
          </span>
        </label>
      )}
    </div>
  );
  return (
    <div className={S.pg}>
      <header className={S.hd}>
        <div className="order-1 shrink-0">
          <KumiroWordmark size={24} />
        </div>
        <nav aria-label={L("pr")} className={S.nv}>
          <div className={S.bar}>
            <div className={S.fill} style={{ width: `${step * 25}%` }} />
          </div>
          <ol className={S.ol}>{([1, 2, 3, 4] as const).map(stepLi)}</ol>
        </nav>
        <div className={S.ctl}>
          <LanguageSwitcher compact />
          <ThemeToggle compact />
          <Button size="sm" disabled={busy} title={outLbl} onClick={onSignOut}>
            <I.LogOut size={14} />
            <span className="sr-only sm:not-sr-only">{outLbl}</span>
          </Button>
        </div>
      </header>
      <main className={step === 3 ? S.mW : S.mN}>
        {err && <AlertBanner tone="danger" className="mb-4" title={err} />}
        <div className={S.cd}>
          <h1 className={S.h1}>{hTitle}</h1>
          <p className={S.sub}>{L(`s${step}`)}</p>
          {step === 1 && s1}
          {step === 2 && (
            <div className="mt-6">
              {fld("onb-room-name", to.roomName, room, setRm0, RM_EX)}
              <p className={`mt-3 mb-2 ${S.ht}`}>{L("sg")}</p>
              <div className="flex flex-wrap gap-2">{ROOMS[purpose].map(chip)}</div>
            </div>
          )}
          {step === 3 && hasAg && (
            <div role="status" data-testid="onboarding-connected-agents" className={S.okBar}>
              <span className={S.row}>
                <I.CheckCircle2 size={16} />
                {to.agentConnected}
                {agents.map((a) => (
                  <Badge key={a.id} tone="success">
                    {a.display_name}
                  </Badge>
                ))}
              </span>
            </div>
          )}
          {step === 3 && orgId && (
            <div className="mt-5">
              <UniversalConnectAgentModal
                mode="inline"
                orgId={orgId}
                roomId={roomId}
                roomName={room}
                onAgentConnected={onConnected}
              />
            </div>
          )}
          {step === 4 && (
            <dl className={roomId ? S.dl : S.dl.replace("sm:grid-cols-3", "sm:grid-cols-2")}>
              <div>
                <dt className={C.muted}>{L("st1")}</dt>
                <dd className={S.dd}>{ws.trim() || L("st1")}</dd>
              </div>
              {roomId && (
                <div>
                  <dt className={C.muted}>{L("st2")}</dt>
                  <dd className={`${S.dd} font-mono`}>#{room.trim() || ROOMS[purpose][0]}</dd>
                </div>
              )}
              <div>
                <dt className={C.muted}>{L("ag")}</dt>
                <dd data-ok={hasAg} className={S.ok}>
                  {agText}
                </dd>
              </div>
            </dl>
          )}
          {step === 4 && ghCard}
          <div className={S.ft}>
            {step > 1 ? (
              <Button onClick={() => go((step - 1) as Step)}>
                <I.ArrowLeft size={16} />
                {to.back}
              </Button>
            ) : (
              <span />
            )}
            <div className={S.row}>
              {step === 3 && !hasAg && (
                <button type="button" onClick={onSkip} className={S.sk}>
                  {L("sk")}
                </button>
              )}
              <Button
                variant={nextVar}
                loading={busy && step < 3}
                disabled={nextOff}
                onClick={onNext}
              >
                {nextLbl}
                {nextIco}
              </Button>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
