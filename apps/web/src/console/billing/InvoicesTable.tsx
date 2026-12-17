import { ExternalLink, FileText } from "lucide-react";
import { formatMoneyCents, sanitizeHttpsUrl, type UnifiedBillingInvoice } from "../../api/billing";
import type { Locale } from "../../shared/i18n";
import { Badge } from "../../shared/ui";
import { billingStatusTone, formatBillingDate } from "./BillingStatusBanner";

interface InvoicesCopy {
  heading: string;
  subtitle: string;
  empty: string;
  colDate: string;
  colPlan: string;
  colTax: string;
  colTotal: string;
  colStatus: string;
  colDocuments: string;
  receipt: string;
  pdf: string;
  refundPrefix: string;
  disputePrefix: string;
  seats: (n: number) => string;
}

const COPY: Record<Locale, InvoicesCopy> = {
  en: {
    heading: "Invoices",
    subtitle: "Issued by Dodo Payments (Merchant of Record).",
    empty: "No invoices yet. Invoices and receipts will appear here after billing activity.",
    colDate: "Date",
    colPlan: "Plan",
    colTax: "Tax",
    colTotal: "Total",
    colStatus: "Status",
    colDocuments: "Documents",
    receipt: "Receipt",
    pdf: "PDF",
    refundPrefix: "Refund",
    disputePrefix: "Dispute",
    seats: (n) => `${n} seats`,
  },
  vi: {
    heading: "Hóa đơn",
    subtitle: "Phát hành bởi Dodo Payments (Merchant of Record).",
    empty:
      "Chưa có hóa đơn nào. Hóa đơn và biên lai sẽ hiển thị tại đây sau khi phát sinh thanh toán.",
    colDate: "Ngày",
    colPlan: "Gói",
    colTax: "Thuế",
    colTotal: "Tổng cộng",
    colStatus: "Trạng thái",
    colDocuments: "Chứng từ",
    receipt: "Biên lai",
    pdf: "PDF",
    refundPrefix: "Hoàn tiền",
    disputePrefix: "Tranh chấp",
    seats: (n) => `${n} ghế`,
  },
  ja: {
    heading: "請求書",
    subtitle: "Dodo Payments（Merchant of Record）が発行します。",
    empty: "請求書はまだありません。お支払いが発生するとここに表示されます。",
    colDate: "日付",
    colPlan: "プラン",
    colTax: "税額",
    colTotal: "合計",
    colStatus: "ステータス",
    colDocuments: "書類",
    receipt: "領収書",
    pdf: "PDF",
    refundPrefix: "返金",
    disputePrefix: "異議",
    seats: (n) => `${n}席`,
  },
};

export interface InvoicesTableProps {
  invoices: UnifiedBillingInvoice[];
  locale: Locale;
}

export function InvoicesTable({ invoices, locale }: InvoicesTableProps) {
  const copy = COPY[locale] ?? COPY.en;

  return (
    <section
      aria-labelledby="billing-invoices-heading"
      data-testid="billing-invoices-section"
      className="min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2
            id="billing-invoices-heading"
            className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
          >
            {copy.heading}
          </h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">{copy.subtitle}</p>
        </div>
        <Badge tone="neutral">{invoices.length}</Badge>
      </div>

      {invoices.length === 0 ? (
        <div className="mt-4 rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
          {copy.empty}
        </div>
      ) : (
        <div className="mt-4 -mx-1 overflow-x-auto px-1">
          <table className="w-full min-w-[620px] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-[var(--k-border)] font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                <th className="py-2.5 pr-4 font-semibold">{copy.colDate}</th>
                <th className="py-2.5 pr-4 font-semibold">{copy.colPlan}</th>
                <th className="py-2.5 pr-4 font-semibold">{copy.colTax}</th>
                <th className="py-2.5 pr-4 font-semibold">{copy.colTotal}</th>
                <th className="py-2.5 pr-4 font-semibold">{copy.colStatus}</th>
                <th className="py-2.5 text-right font-semibold">{copy.colDocuments}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--k-border)]">
              {invoices.map((inv) => {
                const receiptHref = sanitizeHttpsUrl(inv.receipt_url);
                const pdfHref = sanitizeHttpsUrl(inv.invoice_pdf_url);
                const showRefund =
                  Boolean(inv.refund_status) && inv.refund_status.toLowerCase() !== "none";
                const showDispute =
                  Boolean(inv.dispute_status) && inv.dispute_status.toLowerCase() !== "none";
                return (
                  <tr
                    key={inv.id}
                    data-testid={`billing-invoice-row-${inv.id}`}
                    className="align-middle"
                  >
                    <td className="whitespace-nowrap py-3 pr-4 font-mono text-[12px] text-[var(--k-text-secondary)]">
                      {formatBillingDate(inv.created_at, locale)}
                    </td>
                    <td className="py-3 pr-4">
                      <div className="font-medium text-[var(--k-text)]">
                        {inv.plan_code} · {inv.billing_interval}
                      </div>
                      <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                        {inv.dodo_invoice_id ?? inv.id}
                        {inv.seat_quantity > 1 ? ` · ${copy.seats(inv.seat_quantity)}` : ""}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-3 pr-4 font-mono text-[12.5px] text-[var(--k-text-secondary)]">
                      {formatMoneyCents(inv.tax_cents, inv.currency)}
                    </td>
                    <td className="whitespace-nowrap py-3 pr-4 font-mono text-[12.5px] font-semibold text-[var(--k-text)]">
                      {formatMoneyCents(inv.total_cents, inv.currency)}
                      {inv.refunded_cents > 0 && (
                        <div className="text-[11px] font-normal text-[var(--k-text-muted)]">
                          {copy.refundPrefix}: {formatMoneyCents(inv.refunded_cents, inv.currency)}
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-4">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={billingStatusTone(inv.status)}>{inv.status}</Badge>
                        {showRefund && (
                          <Badge
                            tone={billingStatusTone(
                              inv.refund_status === "succeeded" ? "refunded" : inv.refund_status,
                            )}
                          >
                            {copy.refundPrefix}: {inv.refund_status}
                          </Badge>
                        )}
                        {showDispute && (
                          <Badge tone="danger">
                            {copy.disputePrefix}: {inv.dispute_status}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        {receiptHref && (
                          <a
                            href={receiptHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid={`billing-invoice-receipt-${inv.id}`}
                            className="inline-flex min-h-[44px] items-center gap-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                          >
                            {copy.receipt}
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                          </a>
                        )}
                        {pdfHref && (
                          <a
                            href={pdfHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid={`billing-invoice-pdf-${inv.id}`}
                            className="inline-flex min-h-[44px] items-center gap-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                          >
                            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                            {copy.pdf}
                          </a>
                        )}
                        {!receiptHref && !pdfHref && (
                          <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
                            —
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
