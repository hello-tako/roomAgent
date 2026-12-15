import { Link } from "react-router-dom";
import { SUPPORT_EMAIL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { StateIllustration } from "../shared/motion/AgentState";
export function SupportPage() {
  const { locale } = useI18n();
  const text =
    locale === "vi"
      ? {
          title: "Chúng mình có thể giúp gì?",
          body: "Gửi mô tả sự cố, trình duyệt và các bước tái hiện. Đừng gửi mật khẩu, token hay thông tin thanh toán.",
          contact: "Liên hệ hỗ trợ",
          faq: "Câu hỏi thường gặp",
          refund: "Chính sách hoàn tiền",
          docs: "Hướng dẫn kết nối",
          privacy: "Quyền riêng tư",
          terms: "Điều khoản",
        }
      : locale === "ja"
        ? {
            title: "お困りですか？",
            body: "問題の内容、ブラウザ、再現手順をお送りください。パスワード、トークン、決済情報は送らないでください。",
            contact: "サポートへ連絡",
            faq: "よくある質問",
            refund: "返金ポリシー",
            docs: "接続ガイド",
            privacy: "プライバシー",
            terms: "利用規約",
          }
        : {
            title: "How can we help?",
            body: "Send a description of the issue, your browser and steps to reproduce it. Keep passwords, tokens and payment details out of your message.",
            contact: "Contact support",
            faq: "Frequently asked questions",
            refund: "Refund policy",
            docs: "Connection guide",
            privacy: "Privacy",
            terms: "Terms",
          };
  return (
    <section className="v8-support">
      <StateIllustration kind="onboarding-connect" />
      <span className="v8-eyebrow">SUPPORT</span>
      <h1>{text.title}</h1>
      <p>{text.body}</p>
      <a className="v8-contact" href={`mailto:${SUPPORT_EMAIL}`}>
        {text.contact} · {SUPPORT_EMAIL}
      </a>
      <nav aria-label="Support resources">
        <Link to="/#faq">{text.faq}</Link>
        <Link to="/refund">{text.refund}</Link>
        <Link to="/docs#quickstart">{text.docs}</Link>
        <Link to="/privacy">{text.privacy}</Link>
        <Link to="/terms">{text.terms}</Link>
      </nav>
      <p>14-day trial · 100% refund within 14 days</p>
    </section>
  );
}
