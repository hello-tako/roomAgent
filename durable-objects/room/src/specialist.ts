import { artifactObjectKey, specialistRegions, type FileRef } from "@ai-company/domain";
import { ArtifactError, check, conflict, type Region } from "./artifact-draft";
import type { ArtifactSnapshot, CollaborationActor } from "./collaboration";

type Asset = FileRef & {
  creator_id: string;
  creator_type: "employee" | "human";
  filename: string | null;
  media_type: string;
  sha256: string;
};

// Resolve immutable references together. Never accept storage keys, media types or
// agent attribution supplied by a draft. A missing or foreign file looks identical.
export async function designBoard(
  db: D1Database,
  bucket: R2Bucket,
  actor: CollaborationActor,
  regions: Region[],
  version?: ArtifactSnapshot["version"],
) {
  const board = specialistRegions("design", regions);
  check(board?.type === "design");
  const key = (file: FileRef) => `${file.artifact_id}:${file.version}`;
  const files = board.cards.flatMap((card) => [card.image, ...card.attachments]);
  const refs = new Map(files.map((file) => [key(file), file]));
  check(refs.size <= 128, "TOO_MANY_FILES");
  const rows = await db
    .prepare(
      `SELECT v.artifact_id,v.version,v.filename,v.media_type,v.sha256,
      a.creator_id,a.creator_type FROM json_each(?) f
      JOIN artifacts a ON a.id=json_extract(f.value,'$.artifact_id')
      JOIN artifact_versions v ON v.org_id=a.org_id AND v.artifact_id=a.id
        AND v.version=json_extract(f.value,'$.version')
      WHERE a.org_id=? AND a.room_id=?`,
    )
    .bind(JSON.stringify([...refs.values()]), actor.orgId, actor.roomId)
    .all<Asset>();
  // D1 metadata can outlive the object. Probe only distinct, room-scoped versions.
  const assets = new Map<string, Asset>();
  await Promise.all(
    rows.results.map(async (asset) => {
      const path = artifactObjectKey(actor.orgId, actor.roomId, asset.artifact_id, asset.version);
      if (await bucket.head(path)) assets.set(key(asset), asset);
    }),
  );
  const approved = version?.approved_by && version.review === "PASS";
  if (!approved && assets.size !== refs.size) throw new ArtifactError(404, "FILE_NOT_FOUND");
  const resolve = (file: FileRef) => assets.get(key(file)) ?? { ...file, missing: true as const };
  return board.cards.map((card) => {
    const image = resolve(card.image);
    check("missing" in image || image.media_type.startsWith("image/"), "IMAGE_REQUIRED");
    return { ...card, image, attachments: card.attachments.map(resolve) };
  });
}

// This local channel ledger is the entire publishing destination. It references
// the verified snapshot, so a retry cannot supply different copy or a new channel.
export function publications(sql: SqlStorage, id: string, version: number) {
  return sql
    .exec<{ region_id: string; channel: string; published_at: string; actor_id: string }>(
      `SELECT region_id,channel,published_at,actor_id FROM publications
     WHERE draft=? AND version=? ORDER BY rowid`,
      id,
      version,
    )
    .toArray();
}

export function publish(
  sql: SqlStorage,
  actor: CollaborationActor,
  id: string,
  snapshot: ArtifactSnapshot,
  body: Record<string, unknown>,
) {
  const { version: v, type, regions } = snapshot;
  const calendar = specialistRegions(type, regions);
  check(
    calendar?.type === "content" &&
      Object.keys(body).every((k) => k === "sha256" || k === "region_id"),
  );
  const post = calendar.posts.find((p) => p.region_id === body.region_id);
  check(post);
  if (!v.approved_by || v.review !== "PASS" || v.sha256 !== body.sha256)
    conflict("APPROVAL_MISMATCH");
  if (Date.parse(post.scheduled_at) > Date.now()) conflict("NOT_DUE");
  // One statement after R2 I/O rechecks the live draft and inserts at most once.
  sql.exec(
    `INSERT OR IGNORE INTO publications(draft,version,region_id,channel,published_at,actor_id)
    SELECT id,approved_version,?,?,?,? FROM drafts
    WHERE id=? AND seq=? AND canonical_version=? AND approved_version=?`,
    post.region_id,
    post.channel,
    new Date().toISOString(),
    actor.actorId,
    id,
    v.seq,
    v.version,
    v.version,
  );
  const receipt = publications(sql, id, v.version).find((r) => r.region_id === post.region_id);
  if (!receipt) conflict("STALE_DRAFT");
  return { destination: "local", version: v.version, sha256: v.sha256, publication: receipt };
}
