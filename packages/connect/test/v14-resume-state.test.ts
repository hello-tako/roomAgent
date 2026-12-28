import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { heartbeatBackoffMs, ResumeStore, resumeSeqEnabled } from "../src/resume-state.ts";

describe("resume-state", () => {
  it("flag defaults off", () => {
    expect(resumeSeqEnabled({})).toBe(false);
    expect(resumeSeqEnabled({ KUMIRO_V14_RESUME_SEQ: "1" })).toBe(true);
  });
  it("cursor only moves forward and persists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "resume-"));
    const p = join(dir, "sub", "cursors.json");
    const s = new ResumeStore(p);
    expect(await s.sinceFor("r1")).toBe(0);
    expect(await s.advance("r1", 5)).toBe(5);
    expect(await s.advance("r1", 3)).toBe(5);
    expect(await new ResumeStore(p).sinceFor("r1")).toBe(5);
    await expect(s.advance("r1", -1)).rejects.toThrow(RangeError);
  });
  it("tolerates corrupt file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "resume-"));
    const p = join(dir, "c.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(p, "{nope");
    const s = new ResumeStore(p);
    expect(await s.load()).toEqual({});
    await s.advance("r", 2);
    expect(JSON.parse(await readFile(p, "utf8"))).toEqual({ r: 2 });
  });
  it("backoff grows, caps, jitters down", () => {
    expect(heartbeatBackoffMs(0)).toBe(1000);
    expect(heartbeatBackoffMs(3)).toBe(8000);
    expect(heartbeatBackoffMs(30)).toBe(60000);
    expect(heartbeatBackoffMs(30, { jitter: 0.5 })).toBe(54000);
  });
});
