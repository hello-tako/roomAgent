import { designBoard, publications, publish } from "./specialist";
import { createId } from "@ai-company/domain";
import type * as Y from "yjs";
import {
  ArtifactError,
  check,
  conflict,
  createDraft,
  encode,
  materialize,
  packDraft,
  restore,
  size,
  sync,
  validate,
  type Region,
} from "./artifact-draft";
import { artifactTypes, type ArtifactType } from "./artifact-types";

export type CollaborationActor = {
  orgId: string;
  roomId: string;
  actorType: "human" | "employee";
  actorId: string;
  role: "owner" | "approver" | "member" | "agent_readonly";
};
export const artifactScopes = {
  list: "artifact.read",
  get: "artifact.read",
  snapshot: "artifact.read",
  create: "artifact.create",
  sync: "artifact.modify",
  decision: "artifact.modify",
  lease: "artifact.create",
  propose: "artifact.create",
  submit: "artifact.create",
  review: "artifact.review",
  approve: "artifact.approve",
  publish: "artifact.approve",
} as const;
export type ArtifactCommand = {
  op: keyof typeof artifactScopes;
  id: string;
  version: number;
  proposalId: string;
  body: Record<string, unknown>;
  before?: number;
  beforeVersion?: number;
};
type Metadata = {
  id: string;
  type: ArtifactType;
  title: string;
  seq: number;
  canonical_version: number;
  approved_version: number | null;
};
type Draft = Metadata & { state: ArrayBuffer; epoch: number };
type Proposal = {
  id: string;
  region_id: string;
  before: string;
  after: string;
  actor_id: string;
  status: "pending" | "accepted" | "rejected";
  decided_by: string | null;
};
type Lease = {
  region_id: string;
  actor_id: string;
  generation: number;
  expires_at: number;
  renewals: number;
  started_at: number;
};
type VersionRow = {
  contributors: string | null;
  proposal_authors: string | null;
  approved_role: string | null;
  version: number;
  seq: number;
  sha256: string;
  actor_id: string;
  review: "PASS" | "FAIL" | "REVISION_REQUIRED" | null;
  reviewed_by: string | null;
  comment: string | null;
  approved_by: string | null;
};
function exposeVersion({ contributors, proposal_authors, ...row }: VersionRow) {
  return {
    ...row,
    contributors: contributors === null ? null : (JSON.parse(contributors) as string[]),
    proposal_authors: JSON.parse(proposal_authors ?? "[]") as string[],
  };
}
type Version = ReturnType<typeof exposeVersion>;
export type ArtifactSnapshot = {
  version: Version;
  regions: Region[];
  cards?: Awaited<ReturnType<typeof designBoard>>;
  publications?: ReturnType<typeof publications>;
  type: ArtifactType;
  title: string;
};
const metadata = "id,type,title,seq,canonical_version,approved_version";
const versionFields =
  "version,seq,sha256,actor_id,review,reviewed_by,comment,approved_by,contributors,proposal_authors,approved_role";
const proposalFields = "id,region_id,before,after,actor_id,status,decided_by";
function found<T>(value: T | undefined): T {
  if (!value) throw new ArtifactError(404, "NOT_FOUND");
  return value;
}
function permit(allowed: boolean) {
  if (!allowed) throw new ArtifactError(403, "FORBIDDEN");
}
async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// One room per SQLite database. Rehydrate only the requested document. The
// existing RoomDO deleteAll and room artifact prefix sweep cover both stores.
export class Collaboration {
  private sql: SqlStorage;
  constructor(
    private storage: DurableObjectStorage,
    private bucket: R2Bucket,
    private actor: CollaborationActor,
    private db: D1Database,
  ) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS publications (
      draft TEXT,version INTEGER,region_id TEXT,channel TEXT,published_at TEXT,actor_id TEXT,
      PRIMARY KEY(draft,version,region_id));
      CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,type TEXT,title TEXT,seq INTEGER,canonical_version INTEGER DEFAULT 0,
      approved_version INTEGER,state BLOB);
      CREATE TABLE IF NOT EXISTS region_leases (
        draft TEXT,region_id TEXT,actor_id TEXT,generation INTEGER,expires_at INTEGER,PRIMARY KEY(draft,region_id));
      CREATE TABLE IF NOT EXISTS proposals (
        draft TEXT,id TEXT,region_id TEXT,before TEXT,after TEXT,actor_id TEXT,status TEXT,decided_by TEXT,
        PRIMARY KEY(draft,id));
      CREATE TABLE IF NOT EXISTS draft_versions (
        draft TEXT,version INTEGER,seq INTEGER,sha256 TEXT,actor_id TEXT,review TEXT,reviewed_by TEXT,
        comment TEXT,approved_by TEXT,PRIMARY KEY(draft,version),UNIQUE(draft,seq));
      CREATE TABLE IF NOT EXISTS draft_edits (
        draft TEXT,actor TEXT,proposal INTEGER,PRIMARY KEY(draft,actor));
      CREATE TABLE IF NOT EXISTS retired_snapshots (draft TEXT,hash TEXT,PRIMARY KEY(draft,hash));`);
    // Existing RoomDOs can wake with the earlier draft schema.
    if (
      !this.sql.exec("SELECT 1 FROM pragma_table_info('drafts') WHERE name='epoch'").toArray()
        .length
    ) {
      storage.transactionSync(() =>
        this.sql.exec(`ALTER TABLE drafts ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE region_leases ADD COLUMN renewals INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE region_leases ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE draft_versions ADD COLUMN contributors TEXT;
        ALTER TABLE draft_versions ADD COLUMN proposal_authors TEXT;
        ALTER TABLE draft_versions ADD COLUMN approved_role TEXT;`),
      );
    }
  }

  private load(id: string) {
    return found(this.sql.exec<Draft>("SELECT * FROM drafts WHERE id=?", id).toArray()[0]);
  }

  private detail(
    { state, ...meta }: Draft,
    before = Number.MAX_SAFE_INTEGER,
    beforeVersion = Number.MAX_SAFE_INTEGER,
  ) {
    // Always include pending edits. Page older decisions independently of versions.
    const pending = this.sql
      .exec<Proposal & { cursor: number }>(
        `SELECT rowid cursor,${proposalFields} FROM proposals WHERE draft=? AND status='pending'`,
        meta.id,
      )
      .toArray();
    const closed = this.sql
      .exec<Proposal & { cursor: number }>(
        `SELECT rowid cursor,${proposalFields} FROM proposals WHERE draft=? AND status!='pending' AND rowid<? ORDER BY rowid DESC LIMIT 9`,
        meta.id,
        before,
      )
      .toArray();
    const proposals = [...pending, ...closed.slice(0, 8)].sort((a, b) => a.cursor - b.cursor);
    const history = this.sql
      .exec<VersionRow>(
        `SELECT ${versionFields} FROM draft_versions WHERE draft=? AND version<? ORDER BY version DESC LIMIT 51`,
        meta.id,
        beforeVersion,
      )
      .toArray();
    const versions = history.slice(0, 50).reverse().map(exposeVersion);
    return {
      artifact: {
        ...meta,
        regions: materialize(restore(new Uint8Array(state))),
        proposals,
        versions,
        next_before: closed.length > 8 ? closed[7]!.cursor : null,
        next_before_version: history.length > 50 ? versions[0]!.version : null,
      },
    };
  }

  private save(draft: Draft, doc: Y.Doc, author: string, proposal: boolean) {
    validate(draft.type, materialize(doc));
    const packed = packDraft(doc);
    this.sql.exec(
      "UPDATE drafts SET state=?,seq=seq+1,epoch=epoch+? WHERE id=?",
      packed.bytes,
      Number(packed.compacted),
      draft.id,
    );
    this.sql.exec(
      `INSERT INTO draft_edits VALUES (?,?,?) ON CONFLICT(draft,actor)
      DO UPDATE SET proposal=max(proposal,excluded.proposal)`,
      draft.id,
      author,
      Number(proposal),
    );
    return packed;
  }

  private version(id: string, n: number) {
    return exposeVersion(
      found(
        this.sql
          .exec<VersionRow>(
            `SELECT ${versionFields} FROM draft_versions WHERE draft=? AND version=?`,
            id,
            n,
          )
          .toArray()[0],
      ),
    );
  }

  private key(draft: Draft, hash: string) {
    const { orgId, roomId } = this.actor;
    return `org/${orgId}/project/${roomId}/artifact/collab/${draft.id}/${hash}.yjs`;
  }

  private async snapshot(draft: Draft, n: number): Promise<ArtifactSnapshot> {
    const version = this.version(draft.id, n);
    const object = await this.bucket.get(this.key(draft, version.sha256));
    const state = await object?.arrayBuffer();
    if (!state || (await digest(state)) !== version.sha256)
      throw new ArtifactError(503, "SNAPSHOT_UNAVAILABLE");
    const regions = materialize(restore(new Uint8Array(state)));
    return {
      version,
      regions,
      ...(draft.type === "design"
        ? { cards: await designBoard(this.db, this.bucket, this.actor, regions, version) }
        : {}),
      ...(draft.type === "content" ? { publications: publications(this.sql, draft.id, n) } : {}),
      type: draft.type,
      title: draft.title,
    };
  }

  private async submit(draft: Draft, seq: unknown) {
    const { id, canonical_version: latest, state } = draft;
    check(Number.isSafeInteger(seq));
    if (draft.seq !== seq) conflict("STALE_DRAFT");
    const actor = this.actor.actorId;
    const replay = (n: number) => {
      const version = this.version(id, n);
      if (version.seq !== seq || version.actor_id !== actor) conflict("ALREADY_SUBMITTED");
      return { version };
    };
    if (latest && this.version(id, latest).seq === seq) return replay(latest);
    const regions = materialize(restore(new Uint8Array(state)));
    validate(draft.type, regions);
    if (draft.type === "design") await designBoard(this.db, this.bucket, this.actor, regions);
    const sha256 = await digest(state);
    // Conditional, content-addressed writes are retryable even after a lost ACK.
    // R2 validates the supplied checksum. Never advance SQLite on write failure.
    const key = this.key(draft, sha256);
    try {
      const result = await this.bucket.put(key, state, {
        sha256,
        onlyIf: { etagDoesNotMatch: "*" },
      });
      if (!result) {
        const existing = await this.bucket.get(key);
        if (!existing || (await digest(await existing.arrayBuffer())) !== sha256) throw new Error();
      }
    } catch {
      throw new ArtifactError(503, "SNAPSHOT_UNAVAILABLE");
    }
    const result = this.storage.transactionSync(() => {
      const now = this.load(id);
      if (now.seq !== seq) conflict("STALE_DRAFT");
      if (now.canonical_version !== latest) return replay(now.canonical_version);
      // Freeze attribution independently of proposal pagination and retention.
      const edits = this.sql
        .exec<{ actor: string; proposal: number }>(
          "SELECT actor,proposal FROM draft_edits WHERE draft=? ORDER BY actor",
          id,
        )
        .toArray();
      this.sql.exec(
        `INSERT INTO draft_versions(draft,version,seq,sha256,actor_id,contributors,proposal_authors) VALUES (?,?,?,?,?,?,?)`,
        id,
        latest + 1,
        seq,
        sha256,
        actor,
        JSON.stringify(edits.map((e) => e.actor)),
        JSON.stringify(edits.filter((e) => e.proposal).map((e) => e.actor)),
      );
      this.sql.exec("DELETE FROM draft_edits WHERE draft=?", id);
      this.sql.exec("UPDATE drafts SET canonical_version=? WHERE id=?", latest + 1, id);
      // Keep the latest 50 revisions plus all approved versions. Retire only
      // unreferenced objects. An interrupted R2 cleanup is retried on submit.
      const old = this.sql
        .exec<{ sha256: string }>(
          `DELETE FROM draft_versions WHERE draft=? AND version<=? AND approved_by IS NULL RETURNING sha256`,
          id,
          latest + 1 - 50,
        )
        .toArray();
      for (const row of old)
        this.sql.exec("INSERT OR IGNORE INTO retired_snapshots VALUES (?,?)", id, row.sha256);
      return { version: this.version(id, latest + 1) };
    });
    const retired = this.sql
      .exec<{ hash: string }>(
        `SELECT hash FROM retired_snapshots WHERE draft=? AND NOT EXISTS
      (SELECT 1 FROM draft_versions WHERE draft=? AND sha256=hash) LIMIT 8`,
        id,
        id,
      )
      .toArray();
    for (const { hash } of retired) {
      try {
        await this.bucket.delete(this.key(draft, hash));
      } catch {
        break;
      }
      this.sql.exec("DELETE FROM retired_snapshots WHERE draft=? AND hash=?", id, hash);
    }
    return result;
  }

  private decideVersion(draft: Draft, { op, version: n, body }: ArtifactCommand) {
    const { id } = draft;
    const version = this.version(id, n);
    const { actorId, role } = this.actor;
    permit(actorId !== version.actor_id);
    // Legacy snapshots without complete attribution remain readable only.
    if (op === "approve" || body.verdict === "PASS")
      permit(version.contributors !== null && !version.contributors.includes(actorId));
    if (n !== draft.canonical_version || version.approved_by) conflict("VERSION_CLOSED");
    if (op === "review") {
      const { verdict, comment } = body;
      check(verdict === "PASS" || verdict === "FAIL" || verdict === "REVISION_REQUIRED");
      check(comment === undefined || (typeof comment === "string" && size(comment) <= 2048));
      if (version.review) conflict("ALREADY_REVIEWED");
      this.sql.exec(
        "UPDATE draft_versions SET review=?,reviewed_by=?,comment=? WHERE draft=? AND version=?",
        verdict,
        actorId,
        comment ?? null,
        id,
        n,
      );
    } else {
      permit((role === "owner" || role === "approver") && version.reviewed_by !== actorId);
      if (version.review !== "PASS" || body.sha256 !== version.sha256)
        conflict("APPROVAL_MISMATCH");
      this.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE draft_versions SET approved_by=?,approved_role=? WHERE draft=? AND version=?",
          actorId,
          role,
          id,
          n,
        );
        this.sql.exec("UPDATE drafts SET approved_version=? WHERE id=?", n, id);
      });
    }
    return { version: this.version(id, n) };
  }

  private agentEdit(draft: Draft, doc: Y.Doc, { op, body }: ArtifactCommand) {
    const { region_id, generation, action, before, after } = body;
    const { actorId } = this.actor;
    const { id } = draft;
    check(typeof region_id === "string");
    const text = found(doc.getMap<Y.Text>("regions").get(region_id));
    const prev = this.sql
      .exec<Lease>(
        "SELECT region_id,actor_id,generation,expires_at,renewals,started_at FROM region_leases WHERE draft=? AND region_id=?",
        id,
        region_id,
      )
      .toArray()[0];
    const now = Date.now();
    const active = prev && prev.expires_at > now;
    if (op === "lease" && action === undefined) {
      check(generation === undefined);
      if (active) {
        if (prev.actor_id !== actorId) conflict("REGION_BUSY");
        return { lease: prev };
      }
      const lease = {
        region_id,
        actor_id: actorId,
        generation: (prev?.generation ?? 0) + 1,
        expires_at: now + 60000,
        started_at: now,
        renewals: 0,
      };
      this.sql.exec(
        "INSERT OR REPLACE INTO region_leases VALUES (?,?,?,?,?,?,?)",
        id,
        region_id,
        actorId,
        lease.generation,
        lease.expires_at,
        lease.renewals,
        lease.started_at,
      );
      return { lease };
    }
    const revoke = op === "lease" && action === "revoke";
    if (revoke) permit(this.actor.role === "owner" && this.actor.actorType === "human");
    if (!active || (!revoke && prev.actor_id !== actorId) || generation !== prev.generation)
      conflict("LEASE_LOST");
    if (op === "lease") {
      check(revoke || action === "renew" || action === "release");
      const renewals = prev.renewals + Number(action === "renew");
      if (action === "renew" && (renewals > 4 || now >= prev.started_at + 300000))
        conflict("LEASE_LIMIT");
      const expires_at = action === "renew" ? Math.min(now + 60000, prev.started_at + 300000) : 0;
      this.sql.exec(
        "UPDATE region_leases SET expires_at=?,renewals=? WHERE draft=? AND region_id=?",
        expires_at,
        renewals,
        id,
        region_id,
      );
      return { lease: { ...prev, expires_at, renewals } };
    }
    check(typeof before === "string" && typeof after === "string" && before !== after);
    if (before !== text.toString()) conflict("STALE_PROPOSAL");
    validate(
      draft.type,
      materialize(doc).map((r) => (r.id === region_id ? { ...r, text: after } : r)),
    );
    const existing = this.sql
      .exec<Proposal>(
        `SELECT ${proposalFields} FROM proposals WHERE draft=? AND region_id=? AND actor_id=? AND status='pending' AND before=? AND after=? LIMIT 1`,
        id,
        region_id,
        actorId,
        before,
        after,
      )
      .toArray()[0];
    if (existing) return { proposal: existing };
    const used = this.sql
      .exec<{ bytes: number }>(
        `SELECT COALESCE(SUM(length(CAST(before AS BLOB))+length(CAST(after AS BLOB))+256),0) bytes FROM proposals WHERE draft=? AND status='pending'`,
        id,
      )
      .one().bytes;
    if (used + size(before) + size(after) + 256 > 524288)
      throw new ArtifactError(413, "PROPOSAL_LIMIT");
    const proposal = {
      id: crypto.randomUUID(),
      region_id,
      before,
      after,
      actor_id: actorId,
      status: "pending",
      decided_by: null,
    };
    this.sql.exec(
      "INSERT INTO proposals VALUES (?,?,?,?,?,?,'pending',NULL)",
      id,
      proposal.id,
      region_id,
      before,
      after,
      actorId,
    );
    return { proposal };
  }

  private decideProposal(draft: Draft, doc: Y.Doc, { proposalId, body }: ArtifactCommand) {
    const { id } = draft;
    const p = found(
      this.sql
        .exec<Proposal>(
          `SELECT ${proposalFields} FROM proposals WHERE draft=? AND id=?`,
          id,
          proposalId,
        )
        .toArray()[0],
    );
    check(body.decision === "accept" || body.decision === "reject");
    if (p.status !== "pending") conflict("PROPOSAL_CLOSED");
    const accept = body.decision === "accept";
    this.storage.transactionSync(() => {
      if (accept) {
        const text = found(doc.getMap<Y.Text>("regions").get(p.region_id));
        if (text.toString() !== p.before) conflict("STALE_PROPOSAL");
        doc.transact(() => {
          text.delete(0, text.length);
          text.insert(0, p.after);
        });
        this.save(draft, doc, p.actor_id, true);
      }
      this.sql.exec(
        "UPDATE proposals SET status=?,decided_by=? WHERE draft=? AND id=?",
        accept ? "accepted" : "rejected",
        this.actor.actorId,
        id,
        proposalId,
      );
      this.sql.exec(
        `DELETE FROM proposals WHERE draft=? AND rowid IN
        (SELECT rowid FROM proposals WHERE draft=? AND status!='pending' ORDER BY rowid DESC LIMIT -1 OFFSET 64)`,
        id,
        id,
      );
    });
    return this.detail(this.load(id));
  }

  async execute(command: ArtifactCommand) {
    const { op, body, id, version } = command;
    const human = this.actor.actorType === "human";
    if (["sync", "create", "decision", "approve"].includes(op)) permit(human);
    if (op === "propose" || op === "lease")
      permit(!human || (op === "lease" && body.action === "revoke"));
    if (op === "list") {
      const rows = this.sql
        .exec<Metadata & { cursor: number }>(
          `SELECT rowid cursor,${metadata} FROM drafts WHERE rowid<? ORDER BY rowid DESC LIMIT 101`,
          command.before ?? Number.MAX_SAFE_INTEGER,
        )
        .toArray();
      return {
        artifacts: rows.slice(0, 100),
        next_before: rows.length > 100 ? rows[99]!.cursor : null,
      };
    }
    if (op === "create") {
      const { title, type, regions } = body;
      check(typeof title === "string" && title.trim() && size(title) <= 256);
      check(artifactTypes.some((t) => t === type));
      const doc = createDraft(regions);
      validate(type as ArtifactType, materialize(doc));
      const newId = createId("art");
      this.sql.exec(
        "INSERT INTO drafts(id,type,title,seq,state) VALUES (?,?,?,1,?)",
        newId,
        type,
        title.trim(),
        encode(doc),
      );
      return this.detail(this.load(newId));
    }
    const draft = this.load(id);
    if (op === "publish") {
      permit(human && (this.actor.role === "owner" || this.actor.role === "approver"));
      check(draft.type === "content");
      return publish(this.sql, this.actor, id, await this.snapshot(draft, version), body);
    }
    if (op === "get") return this.detail(draft, command.before, command.beforeVersion);
    if (op === "submit") return this.submit(draft, body.seq);
    if (op === "snapshot") return this.snapshot(draft, version);
    if (op === "approve" || op === "review") return this.decideVersion(draft, command);
    const doc = restore(new Uint8Array(draft.state));
    if (op === "sync") {
      if (
        (body.update !== undefined || body.state_vector !== undefined) &&
        (body.epoch ?? 0) !== draft.epoch
      )
        conflict("RESYNC_REQUIRED");
      const { changed, ...delta } = sync(doc, body);
      const packed =
        changed &&
        this.storage.transactionSync(() => this.save(draft, doc, this.actor.actorId, false));
      if (packed && packed.compacted) {
        const { state_vector, update } = sync(restore(packed.bytes), {});
        return { state_vector, update, reset: true, epoch: draft.epoch + 1, seq: draft.seq + 1 };
      }
      return { ...delta, epoch: draft.epoch, seq: draft.seq + Number(changed) };
    }
    if (op === "decision") return this.decideProposal(draft, doc, command);
    return this.agentEdit(draft, doc, command);
  }
}
