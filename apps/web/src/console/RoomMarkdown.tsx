import { Check, Copy } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

export type MarkdownBlock =
  | { type: "code"; language: string; content: string }
  | { type: "quote"; lines: string[] }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "paragraph"; text: string };

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const language = trimmed.slice(3).trim().slice(0, 24);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", language, content: codeLines.join("\n") });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = (lines[i] ?? "").trim();
      if (
        !next ||
        next.startsWith("```") ||
        next.startsWith(">") ||
        /^[-*]\s+/.test(next) ||
        /^\d+\.\s+/.test(next)
      ) {
        break;
      }
      paraLines.push(lines[i] ?? "");
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isUnifiedDiff(language: string, content: string): boolean {
  const normalized = language.toLowerCase();
  if (normalized === "diff" || normalized === "patch") return true;
  const lines = content.split("\n");
  const hasHunk = lines.some((l) => /^@@\s+-\d+/.test(l) || /^(?:\+\+\+|---)\s+/.test(l));
  const hasDelta = lines.some((l) => /^[+-][^+-]/.test(l));
  return hasHunk && hasDelta;
}

function isSafeMediaOrLinkUrl(url: string): boolean {
  return isSafeHttpUrl(url) || (/^\/api\/(?!\/)/.test(url) && !url.includes("\\"));
}

function unescapeMarkdownLabel(label: string): string {
  return label.replace(/\\([\\[\]()])/g, "$1");
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|!\[(?:\\.|[^\]\\\n])*\]\((?:https?:\/\/|\/api\/)[^\s)]+\)|\[(?:\\.|[^\]\\\n])+\]\((?:https?:\/\/|\/api\/)[^\s)]+\)|@[A-Za-z0-9._-]{2,32})/g;

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(INLINE_TOKEN_RE.source, "g");

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${match.index}-${token.slice(0, 8)}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--k-accent)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--k-text)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (token.startsWith("![")) {
      const m = /^!\[((?:\\.|[^\]\\\n])*)\]\(([^\s)]+)\)$/.exec(token);
      if (m && m[2] && isSafeMediaOrLinkUrl(m[2])) {
        nodes.push(
          <img
            key={key}
            src={m[2]}
            alt={unescapeMarkdownLabel(m[1] ?? "")}
            loading="lazy"
            className="my-1.5 max-h-80 max-w-full rounded-lg border border-[var(--k-border)] object-contain"
          />,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("[")) {
      const m = /^\[((?:\\.|[^\]\\\n])+)\]\(([^\s)]+)\)$/.exec(token);
      if (m && m[1] && m[2] && isSafeMediaOrLinkUrl(m[2])) {
        nodes.push(
          <a
            key={key}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--k-accent)] underline decoration-[var(--k-accent)]/40 underline-offset-2 hover:decoration-[var(--k-accent)]"
          >
            {unescapeMarkdownLabel(m[1])}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("@")) {
      nodes.push(
        <span
          key={key}
          className="inline-flex items-center rounded-md border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-1.5 py-0.5 font-mono text-[12px] font-medium text-[var(--k-accent)]"
        >
          {token}
        </span>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export function DiffCodeView({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  return (
    <div
      tabIndex={0}
      aria-label="Code diff"
      className="overflow-x-auto font-mono text-[12px] leading-5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
    >
      {lines.map((line, idx) => {
        const isHunk = line.startsWith("@@");
        const isMeta = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ");
        const isAdded = !isMeta && line.startsWith("+");
        const isRemoved = !isMeta && line.startsWith("-");
        const rowClass = isHunk
          ? "bg-[var(--k-cyan-soft)] text-[var(--k-cyan-text)] font-semibold"
          : isAdded
            ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
            : isRemoved
              ? "bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
              : isMeta
                ? "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] font-medium"
                : "text-[var(--k-text)]";
        return (
          <div key={idx} className={`whitespace-pre px-3 py-0.5 ${rowClass}`}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

function CodeBlock({ language, content }: { language: string; content: string }) {
  const [copied, setCopied] = useState(false);
  const diffMode = isUnifiedDiff(language, content);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)]">
      <div className="flex items-center justify-between border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
        <span className="font-semibold uppercase tracking-wider">
          {diffMode ? language || "diff" : language || "code"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-surface)] hover:text-[var(--k-text)]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[var(--k-success)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {diffMode ? (
        <div className="py-1.5">
          <DiffCodeView content={content} />
        </div>
      ) : (
        <pre
          tabIndex={0}
          aria-label="Code block"
          className="overflow-x-auto bg-[var(--k-surface-warm)] p-3 font-mono text-[12px] leading-5 text-[var(--k-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
        >
          <code>{content}</code>
        </pre>
      )}
    </div>
  );
}

export function RoomMarkdown({ text }: { text: string }) {
  const blocks = parseMarkdownBlocks(text);
  if (blocks.length === 0) return null;

  return (
    <div className="space-y-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
      {blocks.map((block, idx) => {
        if (block.type === "code") {
          return <CodeBlock key={idx} language={block.language} content={block.content} />;
        }
        if (block.type === "quote") {
          return (
            <blockquote
              key={idx}
              className="rounded-r-lg border-l-2 border-[var(--k-accent)]/60 bg-[var(--k-bg-elevated)]/60 py-1.5 pr-3 pl-3 text-[13px] italic text-[var(--k-text-muted)]"
            >
              {block.lines.map((line, li) => (
                <div key={li}>{renderInline(line)}</div>
              ))}
            </blockquote>
          );
        }
        if (block.type === "list") {
          const Tag = block.ordered ? "ol" : "ul";
          return (
            <Tag
              key={idx}
              className={`space-y-0.5 pl-5 ${block.ordered ? "list-decimal" : "list-disc"}`}
            >
              {block.items.map((item, ii) => (
                <li key={ii}>{renderInline(item)}</li>
              ))}
            </Tag>
          );
        }
        const lines = block.text.split("\n");
        return (
          <p key={idx} className="break-words whitespace-pre-wrap">
            {lines.map((line, li) => (
              <Fragment key={li}>
                {li > 0 && <br />}
                {renderInline(line)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
