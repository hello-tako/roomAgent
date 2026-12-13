import { Fragment, type ReactNode } from "react";
import { Link } from "react-router-dom";

/**
 * Minimal, safe renderer for the reviewed legal documents in docs/legal/*.md
 * (headings, paragraphs, lists, pipe tables, **bold**, [links](/path)). No raw HTML is
 * ever interpreted; only same-site paths and https links become anchors.
 */
export type Block =
  | { kind: "h"; level: 1 | 2 | 3; text: string }
  | { kind: "p"; text: string }
  | { kind: "ul" | "ol"; items: string[] }
  | { kind: "table"; head: string[]; rows: string[][] };

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: "p", text: para.join(" ").trim() });
    para = [];
  };
  const cells = (row: string) =>
    row
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flush();
      blocks.push({
        kind: "h",
        level: (heading[1]?.length ?? 1) as 1 | 2 | 3,
        text: heading[2] ?? "",
      });
      continue;
    }
    if (trimmed.startsWith("|")) {
      flush();
      const head = cells(trimmed);
      const rows: string[][] = [];
      i += 1; // separator row
      while (i + 1 < lines.length && (lines[i + 1] ?? "").trim().startsWith("|")) {
        i += 1;
        rows.push(cells(lines[i] ?? ""));
      }
      blocks.push({ kind: "table", head, rows });
      continue;
    }
    const bullet = /^([-*]|\d+\.)\s+(.*)$/.exec(trimmed);
    if (bullet) {
      flush();
      const kind = /\d/.test(bullet[1] ?? "") ? "ol" : "ul";
      const last = blocks[blocks.length - 1];
      if (last && last.kind === kind) last.items.push(bullet[2] ?? "");
      else blocks.push({ kind, items: [bullet[2] ?? ""] });
      continue;
    }
    // Indented continuation of a list item.
    const last = blocks[blocks.length - 1];
    if (
      /^\s{2,}/.test(line) &&
      last &&
      (last.kind === "ul" || last.kind === "ol") &&
      !para.length
    ) {
      last.items[last.items.length - 1] += " " + trimmed;
      continue;
    }
    para.push(trimmed);
  }
  flush();
  return blocks;
}

export function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(<strong key={key++}>{m[1]}</strong>);
    else {
      const href = m[3] ?? "";
      const label = m[2] ?? href;
      if (href.startsWith("/") && !href.startsWith("//"))
        out.push(
          <Link key={key++} to={href} className="text-[var(--k-accent)] hover:underline">
            {label}
          </Link>,
        );
      else if (href.startsWith("https://"))
        out.push(
          <a
            key={key++}
            href={href}
            rel="noopener noreferrer"
            className="text-[var(--k-accent)] hover:underline"
          >
            {label}
          </a>,
        );
      else out.push(label);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function LegalMarkdown({ source }: { source: string }) {
  const blocks = parseMarkdown(source);
  return (
    <div className="space-y-4 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
      {blocks.map((b, i) => {
        if (b.kind === "h") {
          if (b.level === 1) return null; // the page renders its own title
          const cls =
            b.level === 2
              ? "pt-4 text-[19px] font-semibold text-[var(--k-text)]"
              : "pt-2 text-[16px] font-semibold text-[var(--k-text)]";
          return b.level === 2 ? (
            <h2 key={i} className={cls}>
              {renderInline(b.text)}
            </h2>
          ) : (
            <h3 key={i} className={cls}>
              {renderInline(b.text)}
            </h3>
          );
        }
        if (b.kind === "p") return <p key={i}>{renderInline(b.text)}</p>;
        if (b.kind === "table")
          return (
            <div key={i} className="overflow-x-auto rounded-2xl border border-[var(--k-border)]">
              <table className="w-full border-collapse text-left text-[13.5px]">
                <thead>
                  <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
                    {b.head.map((h, j) => (
                      <th key={j} className="px-4 py-2.5 font-semibold text-[var(--k-text)]">
                        {renderInline(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((row, j) => (
                    <tr
                      key={j}
                      className="border-b border-[var(--k-border)] last:border-b-0 align-top"
                    >
                      {row.map((c, k) => (
                        <td
                          key={k}
                          className={`px-4 py-2.5 ${k === 0 ? "w-[34%] text-[var(--k-text)]" : ""}`}
                        >
                          {renderInline(c)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        const Tag = b.kind;
        return (
          <Tag
            key={i}
            className={`${b.kind === "ul" ? "list-disc" : "list-decimal"} space-y-1.5 pl-5`}
          >
            {b.items.map((item, j) => (
              <li key={j}>{renderInline(item)}</li>
            ))}
          </Tag>
        );
      })}
    </div>
  );
}

export function Inline({ text }: { text: string }) {
  return <Fragment>{renderInline(text)}</Fragment>;
}
