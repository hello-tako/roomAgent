import { isDeepStrictEqual as equal } from "node:util";

// Two synthetic, single-pixel RGB PNGs. No remote fixtures or provider requests.
const pixels = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQCDgBAAHkAUEYgvCnAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4VWEDAAQeAa/cMvIvAAAAAElFTkSuQmCC",
];
const uuid = (s) =>
  typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
const identity = (actor) => (actor.id ? { "x-employee-id": actor.id } : {});
function isBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    return globalThis.atob(value).length > 0;
  } catch {
    return false;
  }
}

async function fixtures(type, authors, human, upload) {
  const edits = [];
  const brief =
    type === "design" &&
    (await upload(human, "placeholder-brief.txt", "text/plain", "placeholder-brief"));
  for (const [i, author] of authors.entries()) {
    const label = `placeholder-${i + 1}`;
    let before, after;
    if (type === "screenwriting") {
      before = { heading: `INT. PLACEHOLDER ${i + 1} - DAY`, action: label, dialogue: [] };
      after = { ...before, dialogue: [{ character: label, line: `${label}-line` }] };
    } else if (type === "design") {
      const image = await upload(
        author,
        `${label}.png`,
        "image/png",
        Buffer.from(pixels[i], "base64"),
      );
      before = { option: label, image, attachments: [brief], comments: [] };
      after = {
        ...before,
        option: `${label}-option`,
        comments: [{ image, x: 0.25, y: 0.5, text: `${label}-pin` }],
      };
    } else {
      before = { channel: label, scheduled_at: `2020-01-0${i + 1}T00:00:00Z`, body: label };
      after = { ...before, body: `${label}-post` };
    }
    edits.push({ before: JSON.stringify(before), after: JSON.stringify(after) });
  }
  return edits;
}

// Accept only this run's two exact placeholder edits. Never decide on an existing draft.
export async function seedSpecialist(c, type, { get, request, check, id, sameAuthors }, seeded) {
  const base = `${c.base}/ops/artifacts`;
  const title = `placeholder-${c.run}-${type}`;
  const human = { token: c.human };
  const authors = c.team.slice(0, 2),
    reviewer = c.team[2];
  const authorIds = authors.map((a) => a.id);
  async function post(actor, path, body, headers) {
    const response = await request(c.api + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        authorization: `Bearer ${actor.token}`,
        ...identity(actor),
        "content-type": "application/json",
        ...headers,
      },
      body: headers ? body : JSON.stringify(body),
    });
    check(
      !response.redirected && response.status === (headers ? 201 : 200),
      `seed_http_${Number(response.status)}`,
    );
    check(
      response.headers.get("content-type")?.split(";")[0] === "application/json",
      "unexpected_content_type",
    );
    const value = await response.json();
    check(value && !value.error && !value.duplicate, "invalid_seed_response");
    return value;
  }
  async function upload(actor, filename, media, bytes) {
    const { artifact_id, version } = await post(actor, `${c.base}/artifacts`, bytes, {
      "x-filename": filename,
      "content-type": media,
      "x-idempotency-key": crypto.randomUUID(),
    });
    check(id(artifact_id, "art") && version === 1, "seed_upload");
    return { artifact_id, version };
  }
  const { artifacts } = await get(base, c.human);
  check(!artifacts.some((a) => a.title === title), "seed_title_in_use");
  const edits = await fixtures(type, authors, human, upload);
  const { artifact } = await post(human, base, {
    type,
    title,
    regions: edits.map(({ before }) => ({ text: before })),
  });
  const { regions } = artifact;
  check(
    id(artifact.id, "art") &&
      artifact.type === type &&
      artifact.title === title &&
      artifact.seq === 1 &&
      artifact.canonical_version === 0 &&
      regions.length === 2 &&
      regions[0].id !== regions[1].id &&
      regions.every((r, i) => uuid(r.id) && r.text === edits[i].before),
    "seed_draft",
  );
  seeded[type] = artifact.id;
  const path = `${base}/${artifact.id}`;
  const expected = regions.map((r, i) => ({ id: r.id, text: edits[i].after }));
  for (const [i, author] of authors.entries()) {
    const region_id = regions[i].id;
    const { lease } = await post(author, `${path}/lease`, { region_id });
    check(
      lease.actor_id === author.id &&
        lease.region_id === region_id &&
        Number.isSafeInteger(lease.generation) &&
        lease.generation > 0,
      "seed_lease",
    );
    const lock = { region_id, generation: lease.generation };
    let proposal;
    try {
      ({ proposal } = await post(author, `${path}/proposals`, { ...lock, ...edits[i] }));
      check(
        uuid(proposal.id) &&
          proposal.status === "pending" &&
          proposal.region_id === region_id &&
          proposal.actor_id === author.id &&
          proposal.before === edits[i].before &&
          proposal.after === edits[i].after,
        "seed_proposal",
      );
    } finally {
      await post(author, `${path}/lease`, { ...lock, action: "release" });
    }
    const { artifact: draft } = await post(human, `${path}/proposals/${proposal.id}/decision`, {
      decision: "accept",
    });
    check(
      draft.id === artifact.id &&
        draft.seq === i + 2 &&
        draft.proposals.some(
          (p) => p.id === proposal.id && p.actor_id === author.id && p.status === "accepted",
        ) &&
        equal(draft.regions[i], expected[i]),
      "seed_decision",
    );
  }
  const { version } = await post(authors[0], `${path}/versions`, {
    seq: artifact.seq + edits.length,
  });
  const { sha256 } = version;
  const revision = `${path}/versions/1`;
  const matches = (v) =>
    v.version === 1 &&
    v.sha256 === sha256 &&
    v.seq === 3 &&
    v.actor_id === authors[0].id &&
    sameAuthors(authorIds, v.proposal_authors) &&
    sameAuthors(authorIds, v.contributors);
  check(/^[a-f0-9]{64}$/.test(sha256) && matches(version), "seed_version");
  async function snapshot(actor) {
    const row = await get(revision, actor.token, "application/json", identity(actor));
    check(
      row.title === title &&
        row.type === type &&
        matches(row.version) &&
        row.version.approved_by === null &&
        equal(row.regions, expected),
      "seed_snapshot",
    );
    return row.version;
  }
  const submitted = await snapshot(reviewer);
  check(submitted.review === null && submitted.reviewed_by === null, "seed_already_reviewed");
  const comment = "placeholder-verified-two-edits";
  await post(reviewer, `${revision}/review`, { verdict: "PASS", comment });
  const reviewed = await snapshot(human);
  check(
    reviewed.review === "PASS" &&
      reviewed.reviewed_by === reviewer.id &&
      reviewed.comment === comment,
    "seed_review",
  );
  if (c.awaitHumanApproval) {
    const sync = await post(human, `${path}/sync`, {});
    check(
      sync.changed !== true &&
        sync.reset !== true &&
        Number.isSafeInteger(sync.seq) &&
        sync.seq === artifact.seq + edits.length &&
        (sync.epoch === undefined || (Number.isSafeInteger(sync.epoch) && sync.epoch >= 0)) &&
        isBase64(sync.state_vector) &&
        isBase64(sync.update),
      "seed_sync",
    );
    if (type === "screenwriting") {
      const signal = AbortSignal.timeout(10000);
      let response;
      try {
        response = await request(`${c.api}${revision}/fountain`, {
          method: "GET",
          redirect: "error",
          signal,
          cache: "no-store",
          headers: {
            authorization: `Bearer ${c.human}`,
            accept: "text/plain, application/json",
          },
        });
      } catch (error) {
        check(
          false,
          signal.aborted || error?.name === "TimeoutError"
            ? "request_timeout"
            : "request_or_decode_error",
        );
      }
      check(!response.redirected && response.status === 409, "seed_pre_approval_fountain");
      if (response.headers.get("content-type")?.split(";")[0] === "application/json") {
        const errBody = await response.json().catch(() => null);
        check(errBody?.error?.code === "APPROVAL_REQUIRED", "seed_pre_approval_fountain");
      }
    } else if (type === "content") {
      const view = await get(`${revision}/calendar`, c.human);
      check(
        view.title === title &&
          view.destination === "local" &&
          view.version?.version === 1 &&
          view.version?.approved_by === null &&
          Array.isArray(view.posts) &&
          view.posts.length === 2 &&
          view.posts.every((p) => p.status === "draft" && !p.publication),
        "seed_pre_approval_calendar",
      );
    }
    return artifact.id;
  }
  const { version: approved } = await post(human, `${revision}/approve`, { sha256 });
  check(
    matches(approved) &&
      approved.review === "PASS" &&
      approved.reviewed_by === reviewer.id &&
      id(approved.approved_by, "usr") &&
      ["owner", "approver"].includes(approved.approved_role),
    "seed_approval",
  );
  const rows = expected.map((r) => ({ ...JSON.parse(r.text), region_id: r.id }));
  if (type === "content") {
    for (const { region_id } of rows) {
      const receipt = await post(human, `${revision}/publish`, { region_id, sha256 });
      check(
        receipt.destination === "local" &&
          receipt.sha256 === sha256 &&
          receipt.version === 1 &&
          receipt.publication.region_id === region_id,
        "seed_publish",
      );
    }
  }
  if (type === "screenwriting") {
    const script = await get(`${revision}/fountain`, c.human, "text/plain");
    const lines = rows.flatMap((r) => [
      r.heading,
      `!${r.action}`,
      `@${r.dialogue[0].character.toUpperCase()}\n${r.dialogue[0].line}`,
    ]);
    check(script === [`Title: ${title}`, ...lines].join("\n\n") + "\n", "seed_fountain");
  } else {
    const view = await get(`${revision}/${type === "design" ? "board" : "calendar"}`, c.human);
    check(view.title === title && equal(view.version, approved), "seed_view_version");
    if (type === "design") {
      check(
        view.cards.length === 2 &&
          rows.every((r, i) => {
            const { image, attachments, ...card } = view.cards[i];
            const ref = ({ artifact_id, version }) => ({ artifact_id, version });
            return (
              image.creator_type === "employee" &&
              image.creator_id === authors[i].id &&
              image.media_type === "image/png" &&
              attachments[0].media_type === "text/plain" &&
              !image.missing &&
              !attachments[0].missing &&
              equal({ ...card, image: ref(image), attachments: attachments.map(ref) }, r)
            );
          }),
        "seed_board",
      );
    } else {
      check(
        view.destination === "local" &&
          view.posts.length === 2 &&
          rows.every((r, i) => {
            const { status, publication, ...post } = view.posts[i];
            return (
              status === "published" &&
              equal(post, r) &&
              publication.region_id === r.region_id &&
              publication.channel === r.channel &&
              publication.actor_id === approved.approved_by
            );
          }),
        "seed_calendar",
      );
    }
  }
  return artifact.id;
}
