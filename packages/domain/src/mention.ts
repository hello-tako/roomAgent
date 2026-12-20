interface RoomMember {
  id: string;
  displayName: string;
}

// Skip inline code and fenced examples, including an unfinished fence at end of input.
function prose(body: string): string {
  return body
    .replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(`{1,2})[^`\n]*?\2/gu, " ")
    .normalize("NFC")
    .toLowerCase();
}

const continuation = /^[\p{L}\p{M}\p{N}_@-]|^\.[\p{L}\p{M}\p{N}_-]/u;
const employeeId = /^emp_[a-f0-9]{32}$/u;

/** null means ordinary chat. An empty list means addressed, but no valid recipients. */
export function resolveRoomMentions(
  body: string,
  members: readonly RoomMember[],
  explicit: readonly string[] = [],
): string[] | null {
  const text = prose(body);
  if (!text.includes("@") && explicit.length === 0) return null;
  const aliases = new Map<string, string | null>();
  for (const member of members) {
    const name = member.displayName.trim().normalize("NFC").toLowerCase();
    for (const alias of [name, name.replace(/\s+/gu, "-")]) {
      if (!alias || employeeId.test(alias) || alias.includes("@")) continue;
      const prior = aliases.get(alias);
      // A collision must shadow shorter aliases, even when it has no unique recipient.
      aliases.set(alias, prior === undefined || prior === member.id ? member.id : null);
    }
  }
  for (const member of members) aliases.set(member.id.toLowerCase(), member.id);
  // Retain the legacy MCP labels as metadata only. Neither expands to employee IDs.
  aliases.set("all", "@all");
  aliases.set("here", "@here");
  const resolved = new Set<string>();
  let addressed = explicit.length > 0;
  for (const token of explicit) {
    const id = aliases.get(token.trim().replace(/^@/, "").normalize("NFC").toLowerCase());
    if (id) resolved.add(id);
  }
  const ordered = [...aliases.keys()].sort((a, b) => b.length - a.length);
  for (const match of text.matchAll(/(?<![\p{L}\p{M}\p{N}_.+%@-])@(?=\S)/gu)) {
    addressed = true;
    const rest = text.slice(match.index + 1);
    const key = ordered.find(
      (alias) => rest.startsWith(alias) && !continuation.test(rest.slice(alias.length)),
    );
    const id = key && aliases.get(key);
    if (id) resolved.add(id);
  }
  return addressed ? [...resolved] : null;
}

export function mentionsEmployee(body: string, employeeId: string, displayName = ""): boolean {
  const mentions = resolveRoomMentions(body, [{ id: employeeId, displayName }]);
  if (mentions !== null) return mentions.includes(employeeId);
  // Older bridge clients also addressed an employee with a standalone ID.
  const escaped = employeeId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(
    employeeId &&
    new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_@-])${escaped}(?![\\p{L}\\p{M}\\p{N}_@-])`, "u").test(
      prose(body),
    ),
  );
}
