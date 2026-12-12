export const esc = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );

// Repository Markdown is data, not HTML. The small subset here covers the two
// maintained guides and CHANGELOG, without an HTML passthrough or arbitrary URLs.
function inline(value: string, link: (target: string) => string | undefined): string {
  return value
    .split(/(`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*)/g)
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`"))
        return "<code>" + esc(part.slice(1, -1)) + "</code>";
      if (part.startsWith("**") && part.endsWith("**"))
        return "<strong>" + inline(part.slice(2, -2), link) + "</strong>";
      const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      if (m) {
        const href = link(m[2]!);
        return href
          ? '<a href="' + esc(href) + '">' + inline(m[1]!, link) + "</a>"
          : inline(m[1]!, link);
      }
      return esc(part);
    })
    .join("");
}

export function markdown(
  source: string,
  options: {
    id: string;
    copy: string;
    copied: string;
    link: (value: string) => string | undefined;
  },
) {
  const lines = source.trim().split(/\r?\n/),
    body: string[] = [],
    toc: { id: string; text: string }[] = [];
  const fmt = (s: string) => inline(s, options.link);
  let n = 0;
  while (n < lines.length) {
    const line = lines[n++]!;
    if (!line.trim()) continue;
    if (line.startsWith("```")) {
      const code: string[] = [];
      while (n < lines.length && !lines[n]!.startsWith("```")) code.push(lines[n++]!);
      if (n < lines.length) n++;
      const lang = line.slice(3).trim() || "text";
      body.push(
        '<div class="codebox"><div class="codehead"><span>' +
          esc(lang) +
          '</span><button type="button" data-copy data-copied="' +
          esc(options.copied) +
          '" hidden>' +
          esc(options.copy) +
          '</button></div><pre tabindex="0"><code>' +
          esc(code.join("\n")) +
          "</code></pre></div>",
      );
      continue;
    }
    if (/^#{1,6} /.test(line)) {
      const [, hash, title] = /^(#+)\s+(.+)$/.exec(line)!;
      if (hash!.length === 1) continue;
      const id = options.id + "-" + (toc.length + 1);
      toc.push({ id, text: title!.replaceAll("`", "") });
      const tag = "h" + Math.min(5, hash!.length + 1);
      body.push("<" + tag + ' id="' + id + '">' + fmt(title!) + "</" + tag + ">");
      continue;
    }
    if (/^\|/.test(line)) {
      const table = [line];
      while (n < lines.length && /^\|/.test(lines[n]!)) table.push(lines[n++]!);
      const rows = table
        .filter((row) => !/^\|[ :|-]+\|\s*$/.test(row))
        .map(
          (r, i) =>
            "<tr>" +
            r
              .trim()
              .replace(/^\||\|$/g, "")
              .split("|")
              .map((cell) =>
                i === 0
                  ? '<th scope="col">' + fmt(cell.trim()) + "</th>"
                  : "<td>" + fmt(cell.trim()) + "</td>",
              )
              .join("") +
            "</tr>",
        );
      body.push(
        '<div class="tablewrap"><table><thead>' +
          rows[0] +
          "</thead><tbody>" +
          rows.slice(1).join("") +
          "</tbody></table></div>",
      );
      continue;
    }
    const pattern = /^\s*(?:[-*]|\d+\.)\s+/;
    if (pattern.test(line)) {
      const tag = /^\s*\d/.test(line) ? "ol" : "ul";
      const items = [line];
      while (n < lines.length && pattern.test(lines[n]!)) items.push(lines[n++]!);
      body.push(
        "<" +
          tag +
          ">" +
          items.map((x) => "<li>" + fmt(x.replace(pattern, "")) + "</li>").join("") +
          "</" +
          tag +
          ">",
      );
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      body.push("<hr>");
      continue;
    }
    if (line.startsWith(">")) {
      body.push("<blockquote>" + fmt(line.replace(/^>\s?/, "")) + "</blockquote>");
      continue;
    }
    body.push("<p>" + fmt(line) + "</p>");
  }
  return { body: body.join("\n"), toc };
}
