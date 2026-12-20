import { expect, it, vi } from "vitest";
import {
  contentPlaybook,
  designPlaybook,
  screenwritingPlaybook,
  specialistInstructions,
  type SpecialistTeam,
} from "../src";

function setup() {
  const member = (id: string) => ({ id, send: vi.fn<SpecialistTeam["human"]>() });
  const human = vi
    .fn<SpecialistTeam["human"]>()
    .mockResolvedValue(Response.json({ artifacts: [] }));
  const team: SpecialistTeam = {
    human,
    authors: [member("placeholder-a"), member("placeholder-b")],
    reviewer: member("placeholder-reviewer"),
    review: vi.fn(),
    decide: vi.fn(),
    confirm: vi.fn(),
  };
  return { team, human };
}
const brief = { title: "placeholder-title", brief: "placeholder-brief" };

it("rejects duplicate author or reviewer identities and reused transports before starting", async () => {
  const { team, human } = setup();
  const [a, b] = team.authors;
  const assignment = { initial: "placeholder-option", write: vi.fn() };
  for (const invalid of [
    { ...team, authors: [a, { ...b, id: a.id }] as const },
    { ...team, reviewer: { ...team.reviewer, id: b.id } },
    { ...team, reviewer: { ...team.reviewer, send: a.send } },
  ]) {
    await expect(
      designPlaybook(invalid, {
        ...brief,
        briefFilename: "placeholder-brief.txt",
        assignments: [assignment, assignment],
      }),
    ).rejects.toThrow("independent reviewer");
  }
  expect(human).not.toHaveBeenCalled();
  expect(assignment.write).not.toHaveBeenCalled();
});

it("does not run designers or upload files when room access fails", async () => {
  const { team, human } = setup();
  human.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const assignment = { initial: "placeholder-option", write: vi.fn() };
  await expect(
    designPlaybook(team, {
      ...brief,
      briefFilename: "placeholder-brief.txt",
      assignments: [assignment, assignment],
    }),
  ).rejects.toThrow("404");
  expect(human).toHaveBeenCalledTimes(1);
  expect(assignment.write).not.toHaveBeenCalled();
  for (const author of team.authors) expect(author.send).not.toHaveBeenCalled();
});

it("requires a changed contribution from each writer", async () => {
  const { team, human } = setup();
  const initial = { heading: "INT. STUDIO - DAY", action: "placeholder-action", dialogue: [] };
  await expect(
    screenwritingPlaybook(team, {
      ...brief,
      assignments: [
        { initial, write: async () => ({ ...initial, action: "placeholder-change" }) },
        { initial, write: async () => initial },
      ],
    }),
  ).rejects.toThrow("Both authors");
  expect(human).toHaveBeenCalledTimes(1);
  expect(team.decide).not.toHaveBeenCalled();
});

it("gives each specialist its own role, procedure, output criteria and checklist", async () => {
  const initial = {
    channel: "placeholder-channel",
    scheduled_at: "2030-01-01T00:00:00Z",
    body: "placeholder-copy",
  };
  const write = vi.fn<(prompt: string) => Promise<typeof initial>>().mockResolvedValue(initial);
  const { team } = setup();
  await expect(
    contentPlaybook(team, {
      ...brief,
      publishDue: false,
      assignments: [
        { initial, write },
        { initial, write },
      ],
    }),
  ).rejects.toThrow("Both authors");
  for (const field of ["role", "steps", "criteria", "checklist"] as const) {
    const values = Object.values(specialistInstructions).map((guide) => guide[field]);
    expect(new Set(values).size).toBe(3);
    for (const [prompt] of write.mock.calls)
      expect(prompt).toContain(specialistInstructions.content[field]);
  }
});
