import { ArrowUpRight, Mail } from "lucide-react";
import { Link } from "react-router-dom";
import { SUPPORT_EMAIL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  GlassBoxThoughtIcon,
  MerkleAuditIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { StateIllustration } from "../shared/motion/AgentState";

export function SupportPage() {
  const { locale } = useI18n();
  const text =
    locale === "vi"
      ? {
          eyebrow: "SUPPORT",
          title: "Chúng mình có thể giúp gì?",
          body: "Gửi mô tả sự cố, trình duyệt và các bước tái hiện. Đừng gửi mật khẩu, token hay thông tin thanh toán.",
          contact: "Liên hệ hỗ trợ",
          resourcesHeading: "Tài nguyên tự phục vụ",
          faq: "Câu hỏi thường gặp",
          faqDesc: "Giải đáp nhanh về kết nối agent, khóa tệp, dùng thử và hoàn tiền.",
          refund: "Chính sách hoàn tiền",
          refundDesc: "Hoàn tiền 100% trong vòng 14 ngày kể từ lần thanh toán đầu tiên.",
          docs: "Hướng dẫn kết nối",
          docsDesc: "Cài đặt MCP cho Claude Code, Codex, Gemini CLI và Cursor trong 60 giây.",
          privacy: "Quyền riêng tư",
          privacyDesc: "Cách Kumiro bảo vệ dữ liệu phòng, mã nguồn và nhật ký kiểm toán.",
          terms: "Điều khoản",
          termsDesc: "Điều khoản dịch vụ, gói sử dụng và quy chuẩn vận hành workspace.",
          guarantee: "14-day trial · 100% refund within 14 days",
        }
      : locale === "ja"
        ? {
            eyebrow: "SUPPORT",
            title: "お困りですか？",
            body: "問題の内容、ブラウザ、再現手順をお送りください。パスワード、トークン、決済情報は送らないでください。",
            contact: "サポートへ連絡",
            resourcesHeading: "セルフサービス資料",
            faq: "よくある質問",
            faqDesc: "エージェント接続、ファイルリース、トライアル・返金に関する回答。",
            refund: "返金ポリシー",
            refundDesc: "初回のお支払いから14日以内の100%返金保証について。",
            docs: "接続ガイド",
            docsDesc: "Claude Code・Codex・Gemini CLI・CursorのMCP接続手順。",
            privacy: "プライバシー",
            privacyDesc: "ルーム内容・コード・監査ログの取り扱いとデータ保護方針。",
            terms: "利用規約",
            termsDesc: "サービス利用条件、プラン上限およびワークスペース運用規定。",
            guarantee: "14-day trial · 100% refund within 14 days",
          }
        : {
            eyebrow: "SUPPORT",
            title: "How can we help?",
            body: "Send a description of the issue, your browser and steps to reproduce it. Keep passwords, tokens and payment details out of your message.",
            contact: "Contact support",
            resourcesHeading: "Self-serve resources",
            faq: "Frequently asked questions",
            faqDesc: "Answers on MCP agents, file leases, merge gates, and billing.",
            refund: "Refund policy",
            refundDesc: "Full 100% refund within 14 days of first payment via Dodo Payments.",
            docs: "Connection guide",
            docsDesc: "Connect Claude Code, Codex, Gemini CLI, or Cursor in under 60 seconds.",
            privacy: "Privacy",
            privacyDesc: "How Kumiro protects room content, code access, and retention.",
            terms: "Terms",
            termsDesc: "Service terms, workspace governance, and commercial billing rules.",
            guarantee: "14-day trial · 100% refund within 14 days",
          };

  const resources = [
    {
      to: "/#faq",
      label: text.faq,
      desc: text.faqDesc,
      Icon: GlassBoxThoughtIcon,
    },
    {
      to: "/refund",
      label: text.refund,
      desc: text.refundDesc,
      Icon: ZeroTrustHitlIcon,
    },
    {
      to: "/docs#quickstart",
      label: text.docs,
      desc: text.docsDesc,
      Icon: ProtocolMcpIcon,
    },
    {
      to: "/privacy",
      label: text.privacy,
      desc: text.privacyDesc,
      Icon: MerkleAuditIcon,
    },
    {
      to: "/terms",
      label: text.terms,
      desc: text.termsDesc,
      Icon: SequenceStreamIcon,
    },
  ];

  return (
    <div className="overflow-x-clip">
      <section className="v8-support">
        <div className="k-specular-card k-optical-grid-bg rounded-[24px] p-6 sm:p-10">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
              <StateIllustration kind="onboarding-connect" />
            </span>
            <span className="v8-eyebrow rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1">
              {text.eyebrow}
            </span>
          </div>

          <h1>{text.title}</h1>
          <p className="mt-4 max-w-2xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
            {text.body}
          </p>

          <div className="mt-7 flex flex-wrap items-center gap-4">
            <a className="v8-contact" href={`mailto:${SUPPORT_EMAIL}`}>
              <Mail className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {text.contact} · {SUPPORT_EMAIL}
              </span>
              <ArrowUpRight className="h-4 w-4 shrink-0" aria-hidden="true" />
            </a>
          </div>
        </div>

        <div className="mt-10">
          <div className="mb-4 font-mono text-[11.5px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
            {text.resourcesHeading}
          </div>
          <nav
            aria-label="Support resources"
            className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
          >
            {resources.map(({ to, label, desc, Icon }) => (
              <div key={to} className="v8-support-tile min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  >
                    <Icon size={18} />
                  </span>
                  <ArrowUpRight aria-hidden="true" className="h-4 w-4 text-[var(--k-text-muted)]" />
                </div>
                <Link
                  to={to}
                  className="inline-flex min-h-[44px] items-center text-[15px] font-semibold text-[var(--k-text)] after:absolute after:inset-0 hover:text-[var(--k-accent)] focus-visible:outline-none"
                >
                  {label}
                </Link>
                <p className="m-0 text-[13px] leading-relaxed text-[var(--k-text-muted)]">{desc}</p>
              </div>
            ))}
          </nav>
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-5 py-4 shadow-[var(--k-shadow-xs)]">
          <div className="flex items-center gap-2.5 text-[13.5px] font-medium text-[var(--k-text-secondary)]">
            <ZeroTrustHitlIcon size={18} className="text-[var(--k-success)]" />
            <span>{text.guarantee}</span>
          </div>
          <span className="font-mono text-[12px] text-[var(--k-text-muted)]">Dodo Payments</span>
        </div>
      </section>
    </div>
  );
}
