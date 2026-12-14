// Supply three independently authenticated transports, scoped to the same room.
// Paths are relative to /orgs/:orgId/rooms/:roomId. No provider credentials needed.
type Transport = (path: string, init?: RequestInit) => Promise<Response>;
type Region = { id: string; text: string };
type Draft = { id: string; seq: number; regions: Region[] };
type Revision = { version: number; sha256: string };
type FileRef = { artifact_id: string; version: number };
export type SpecialistTeam = {
  human: Transport;
  author: Transport;
  reviewer: Transport;
  confirm: (snapshot: { title: string; regions: Region[]; version: Revision }) => Promise<boolean>;
};
const base = "/ops/artifacts";
async function checked(response: Promise<Response>) {
  const res = await response;
  if (!res.ok) throw new Error(`Playbook request failed (${res.status})`);
  return res;
}
async function request<T>(send: Transport, path: string, body?: unknown): Promise<T> {
  const response = await checked(
    send(
      path,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
  return response.json();
}

async function collaborate(
  team: SpecialistTeam,
  type: string,
  title: string,
  edits: { before: object; after: object }[],
) {
  const { human, author, reviewer } = team;
  const { artifact } = await request<{ artifact: Draft }>(human, base, {
    type,
    title,
    regions: edits.map(({ before }) => ({ text: JSON.stringify(before) })),
  });
  const path = `${base}/${artifact.id}`;
  const proposals = await Promise.all(
    [author, reviewer].map(async (agent, i) => {
      const { id: region_id, text: before } = artifact.regions[i]!;
      const { lease } = await request<{ lease: { generation: number } }>(agent, `${path}/lease`, {
        region_id,
      });
      const lock = { region_id, generation: lease.generation };
      try {
        const { proposal } = await request<{ proposal: { id: string } }>(
          agent,
          `${path}/proposals`,
          {
            ...lock,
            before,
            after: JSON.stringify(edits[i]!.after),
          },
        );
        return proposal.id;
      } finally {
        await request(agent, `${path}/lease`, { ...lock, action: "release" });
      }
    }),
  );
  let draft = artifact;
  for (const proposal of proposals) {
    const result = await request<{ artifact: Draft }>(
      human,
      `${path}/proposals/${proposal}/decision`,
      { decision: "accept" },
    );
    draft = result.artifact;
  }
  const { version } = await request<{ version: Revision }>(author, `${path}/versions`, {
    seq: draft.seq,
  });
  const revision = `${path}/versions/${version.version}`;
  const review = await request<{ regions: Region[]; version: Revision }>(reviewer, revision);
  if (
    review.version.sha256 !== version.sha256 ||
    review.regions.length !== edits.length ||
    review.regions.some((r, i) => r.text !== JSON.stringify(edits[i]!.after))
  )
    throw new Error("Unexpected sample changes");
  await request(reviewer, `${revision}/review`, {
    verdict: "PASS",
    comment: "Both contributions match the brief.",
  });
  const snapshot = await request<Parameters<SpecialistTeam["confirm"]>[0]>(human, revision);
  if (snapshot.version.sha256 !== version.sha256 || !(await team.confirm(snapshot)))
    throw new Error("Approval withheld");
  await request(human, `${revision}/approve`, { sha256: version.sha256 });
  return { revision, version, artifactId: artifact.id, regions: draft.regions };
}

export async function screenwritingPlaybook(team: SpecialistTeam) {
  const edits = [
    {
      heading: "INT. BOATHOUSE - NIGHT",
      action: "Lan lights a lantern.",
      character: "Lan",
      line: "Còn ai bên kia không?",
    },
    {
      heading: "EXT. RIVER - DAWN",
      action: "A second lantern rises from the mist.",
      character: "Minh",
      line: "Tôi ở đây.",
    },
  ].map(({ heading, action, character, line }) => ({
    before: { heading, action, dialogue: [] },
    after: { heading, action, dialogue: [{ character, line }] },
  }));
  const run = await collaborate(team, "screenwriting", "Two lanterns", edits);
  const script = await (await checked(team.human(`${run.revision}/fountain`))).text();
  return { ...run, script };
}

// Two small, original indexed PNGs of the river at night and at sunrise.
const images = [
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAMAAAAO0sygAAAACVBMVEUTM0gdcof/zGZbWrxeAAAAUUlEQVR42u3TOQoAIBQDUZP7H1pBFBT3NBaZ2rzKH4JzVzEnzp8JUhRUgBQFAz8Ai38AQADSGKXLW6gztB1cYzfAqAkxfIp5m+keOMqAgT+ACHi6BNTJ7xkWAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAMAAAAO0sygAAAACVBMVEX4mGXaQVz/+sOO7RQ+AAAAUUlEQVR42u3Tuw4AEABDUe3/fzSJIEi8uhh6Zz0xEIJzc8yJ82eCFAUVIEXBwA/A2zsAIABpjNLlX6gz9B3M+8EItNtspytgYhaHIGbAwB9ABKFwBNTk0rYiAAAAAElFTkSuQmCC",
];
async function upload(
  send: Transport,
  filename: string,
  media: string,
  body: BodyInit,
): Promise<FileRef> {
  const res = await checked(
    send("/artifacts", {
      method: "POST",
      body,
      headers: {
        "x-idempotency-key": crypto.randomUUID(),
        "x-filename": filename,
        "content-type": media,
      },
    }),
  );
  const { artifact_id, version } = (await res.json()) as FileRef;
  return { artifact_id, version };
}
export async function designPlaybook(team: SpecialistTeam) {
  // Do not write any files if the collaboration gateway is off or inaccessible.
  await request(team.human, base);
  const brief = await upload(
    team.human,
    "brief.txt",
    "text/plain",
    "Show two different times of day. Leave space for the film title.",
  );
  const edits = await Promise.all(
    [team.author, team.reviewer].map(async (agent, i) => {
      const image = await upload(
        agent,
        `option-${i}.png`,
        "image/png",
        Uint8Array.from(atob(images[i]!), (c) => c.charCodeAt(0)),
      );
      const before = { image, option: `Study ${i + 1}`, comments: [], attachments: [brief] };
      const pin = {
        image,
        x: i ? 0.28 : 0.7,
        y: 0.42,
        text: "Keep this light clear of the title.",
      };
      return {
        before,
        after: {
          ...before,
          option: i ? "Sunrise" : "Night crossing",
          figma_url: `https://www.figma.com/design/placeholder-river/Poster?node-id=${i}`,
          comments: [pin],
        },
      };
    }),
  );
  const run = await collaborate(team, "design", "Poster options", edits);
  return {
    ...run,
    board: await request<{ cards: unknown[] }>(team.human, `${run.revision}/board`),
  };
}

export async function contentPlaybook(team: SpecialistTeam) {
  const edits = ["newsletter", "community"].map((channel, i) => {
    const before = {
      channel,
      scheduled_at: new Date(Date.now() - (2 - i) * 60000).toISOString(),
      body: "Announce the screening.",
    };
    return {
      before,
      after: {
        ...before,
        body: i
          ? "Join the riverside screening at dusk."
          : "Two lanterns premieres Friday. Reserve a seat by the river.",
      },
    };
  });
  const run = await collaborate(team, "content", "Screening calendar", edits);
  for (const region of run.regions)
    await request(team.human, `${run.revision}/publish`, {
      region_id: region.id,
      sha256: run.version.sha256,
    });
  return {
    ...run,
    calendar: await request<{ posts: unknown[] }>(team.human, `${run.revision}/calendar`),
  };
}
