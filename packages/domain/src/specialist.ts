import { isId } from "./ids";

export type Scene = {
  heading: string;
  action: string;
  dialogue: { character: string; line: string }[];
};
export type FileRef = { artifact_id: string; version: number };
export type DesignCard = {
  option: string;
  image: FileRef;
  attachments: FileRef[];
  figma_url?: string;
  comments: { image: FileRef; x: number; y: number; text: string }[];
};
export type CalendarPost = { channel: string; scheduled_at: string; body: string };

type Fields = Record<string, unknown>;
const fields = (v: unknown, keys: string[]): v is Fields =>
  !!v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.keys(v).every((k) => keys.includes(k));
const line = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max && !!v.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);

function scene(v: unknown): v is Scene {
  return (
    fields(v, ["heading", "action", "dialogue"]) &&
    line(v.heading, 180) &&
    line(v.action, 4000) &&
    Array.isArray(v.dialogue) &&
    v.dialogue.length <= 128 &&
    v.dialogue.every(
      (d: unknown) =>
        fields(d, ["character", "line"]) && line(d.character, 80) && line(d.line, 2000),
    )
  );
}

function file(v: unknown): v is FileRef {
  return (
    fields(v, ["artifact_id", "version"]) &&
    typeof v.artifact_id === "string" &&
    isId(v.artifact_id, "art") &&
    typeof v.version === "number" &&
    Number.isInteger(v.version) &&
    v.version >= 1 &&
    v.version <= 1_000_000
  );
}

function figma(v: unknown): boolean {
  if (!line(v, 2048)) return false;
  try {
    const url = new URL(v);
    return (
      ["https://www.figma.com", "https://figma.com"].includes(url.origin) &&
      !url.username &&
      !url.password &&
      /^\/(design|file|proto|board)\/[a-zA-Z0-9_-]+(\/|$)/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

const coordinate = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;

function card(v: unknown): v is DesignCard {
  if (!fields(v, ["option", "image", "figma_url", "attachments", "comments"])) return false;
  const image = v.image;
  return (
    line(v.option, 240) &&
    file(image) &&
    (v.figma_url === undefined || figma(v.figma_url)) &&
    Array.isArray(v.attachments) &&
    v.attachments.length <= 8 &&
    v.attachments.every(file) &&
    Array.isArray(v.comments) &&
    v.comments.length <= 64 &&
    v.comments.every(
      (c: unknown) =>
        fields(c, ["image", "x", "y", "text"]) &&
        file(c.image) &&
        c.image.artifact_id === image.artifact_id &&
        c.image.version === image.version &&
        coordinate(c.x) &&
        coordinate(c.y) &&
        line(c.text, 1000),
    )
  );
}

function post(v: unknown): v is CalendarPost {
  if (
    !fields(v, ["channel", "scheduled_at", "body"]) ||
    typeof v.channel !== "string" ||
    !/^[a-z][a-z0-9_-]{0,47}$/.test(v.channel) ||
    typeof v.body !== "string" ||
    !v.body.trim() ||
    v.body.length > 16000 ||
    typeof v.scheduled_at !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v.scheduled_at)
  )
    return false;
  const time = Date.parse(v.scheduled_at);
  return (
    Number.isFinite(time) &&
    new Date(time).toISOString() === v.scheduled_at.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")
  );
}

type Region = { id: string; text: string };
export function specialistRegions(type: string, regions: readonly Region[]) {
  if (!regions.length) return null;
  let values: unknown[];
  try {
    values = regions.map(({ text }) => JSON.parse(text));
  } catch {
    return null;
  }
  const withId = <T>(value: T, i: number) => ({ ...value, region_id: regions[i]!.id });
  if (type === "screenwriting" && values.every(scene))
    return { type, scenes: values.map(withId) } as const;
  if (type === "design" && values.every(card)) return { type, cards: values.map(withId) } as const;
  if (type === "content" && values.every(post)) return { type, posts: values.map(withId) } as const;
  return null;
}

export function fountain(title: string, scenes: Scene[]): string {
  const blocks = ["Title: " + title.replace(/\s+/g, " ").trim()];
  for (const s of scenes) {
    const heading = s.heading.trim().toUpperCase();
    blocks.push(/^(INT|EXT|INT\.\/EXT|I\/E|EST)\. /u.test(heading) ? heading : `.${heading}`);
    blocks.push(`!${s.action.trim()}`);
    for (const d of s.dialogue)
      blocks.push(`@${d.character.trim().toUpperCase()}\n${d.line.trim()}`);
  }
  return blocks.join("\n\n") + "\n";
}
