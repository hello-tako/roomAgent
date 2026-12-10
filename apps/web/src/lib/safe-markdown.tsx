import { Fragment, type ReactNode } from "react";

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(https?:\/\/[^\s)<>]+)|(@[A-Za-z0-9._-]+)|(\b(?:apps|packages|durable-objects|docs|src|migrations|scripts)\/[A-Za-z0-9._/-]+\b)|(\b[0-9a-f]{7,40}\b)/g;

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function renderInline(line: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  INLINE_TOKEN_RE.lastIndex = 0;

  while ((match = INLINE_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const [full, inlineCode, bold, url, mention, filePath, sha] = match;
    const tokenKey = `${keyPrefix}-${match.index}`;

    if (inlineCode) {
      nodes.push(
        <code
          key={tokenKey}
          className="rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--text-primary)]"
        >
          {inlineCode.slice(1, -1)}
        </code>,
      );
    } else if (bold) {
      nodes.push(
        <strong key={tokenKey} className="font-semibold text-[var(--text-primary)]">
          {bold.slice(2, -2)}
        </strong>,
      );
    } else if (url && isSafeHttpUrl(url)) {
      nodes.push(
        <a
          key={tokenKey}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--accent)] underline decoration-[var(--accent-border)] underline-offset-2 hover:opacity-85"
        >
          {url}
        </a>,
      );
    } else if (mention) {
      nodes.push(
        <span
          key={tokenKey}
          className="rounded bg-[var(--accent-soft)] px-1 py-0.5 font-medium text-[var(--accent)]"
        >
          {mention}
        </span>,
      );
    } else if (filePath) {
      nodes.push(
        <code
          key={tokenKey}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--text-secondary)]"
        >
          {filePath}
        </code>,
      );
    } else if (sha && /[a-f]/.test(sha) && /[0-9]/.test(sha)) {
      nodes.push(
        <code
          key={tokenKey}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--text-secondary)]"
        >
          {sha.length > 12 ? sha.slice(0, 7) : sha}
        </code>,
      );
    } else {
      nodes.push(full);
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

/**
 * Renders chat/PR markdown safely into pure React nodes.
 * Never injects raw HTML or uses dangerouslySetInnerHTML.
 */
export function SafeMarkdown({ content }: { content: string }) {
  const segments = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-1.5 break-words text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
      {segments.map((segment, segIdx) => {
        if (segment.startsWith("```") && segment.endsWith("```")) {
          const inner = segment.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, "");
          return (
            <pre
              key={`code-${segIdx}`}
              className="overflow-x-auto rounded-md border border-[var(--border-default)] bg-[var(--bg-code)] p-3 font-mono text-[12px] leading-5 text-[#e2e8f0]"
            >
              <code>{inner}</code>
            </pre>
          );
        }

        const lines = segment.split("\n");
        return (
          <Fragment key={`txt-${segIdx}`}>
            {lines.map((line, lineIdx) => {
              if (line.trim().length === 0 && lines.length > 1) {
                return <div key={`br-${segIdx}-${lineIdx}`} className="h-1" />;
              }
              return (
                <p key={`ln-${segIdx}-${lineIdx}`} className="m-0">
                  {renderInline(line, `${segIdx}-${lineIdx}`)}
                </p>
              );
            })}
          </Fragment>
        );
      })}
    </div>
  );
}
