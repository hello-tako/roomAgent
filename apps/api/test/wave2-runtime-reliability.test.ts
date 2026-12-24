import { MAX_ARTIFACT_BYTES, sha256Hex } from "@ai-company/domain";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { handleQueue } from "../src/events/consumer";
import { getPullRequestCiState } from "../src/github-ci";
import { sweepRecovery } from "../src/recovery";
import { artifactStub, createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

describe("Wave 2 core runtime reliability", () => {
  it("completes a typed coding DAG task via completeAfterGitHubMerge, releases leases, and unblocks child nodes", async () => {
    const { store, org } = await createStudio("W2 Typed DAG PR");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Coder");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "DAG Merge Room", departmentId: null });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: worker.id });

    const plan = await taskStub(org.id).plan({
      orgId: org.id,
      employeeId: worker.id,
      roomId: room.id,
      idempotencyKey: "w2_typed_dag_plan_01",
      tasks: [
        {
          key: "code",
          title: "Dynamic Next route",
          objective: "Add user page",
          work_kind: "coding",
          suggested_paths: ["apps/web/**"],
          depends_on: [],
        },
        {
          key: "followup",
          title: "Publish notes",
          objective: "Summarize PR",
          work_kind: "support",
          suggested_paths: [],
          depends_on: ["code"],
        },
      ],
    });
    expect(plan.reason).toBe("ALLOWED");
    const codeId = plan.tasks!.find((t) => t.key === "code")!.id;
    const followupId = plan.tasks!.find((t) => t.key === "followup")!.id;

    expect(
      (
        await taskStub(org.id).claim({
          orgId: org.id,
          employeeId: worker.id,
          taskId: codeId,
          idempotencyKey: "w2_claim_code",
        })
      ).decision,
    ).toBe("ALLOW");
    for (const cmd of ["ack", "start"] as const) {
      expect(
        (
          await taskStub(org.id).execute({
            orgId: org.id,
            actorType: "employee",
            actorId: worker.id,
            idempotencyKey: `w2_code_${cmd}`,
            command: cmd,
            taskId: codeId,
            assigneeId: null,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          })
        ).decision,
      ).toBe("ALLOW");
    }

    const lease = await taskStub(org.id).acquireLease({
      orgId: org.id,
      employeeId: worker.id,
      taskId: codeId,
      repo: "hello-tako/roomagent",
      paths: ["apps/web/**"],
      ttlS: 600,
      idempotencyKey: "w2_code_lease",
    });
    expect(lease.decision).toBe("ALLOW");

    // Verify Next.js [id] path coverage under lease
    const covered = await taskStub(org.id).checkPathsCoveredByLease({
      orgId: org.id,
      employeeId: worker.id,
      taskId: codeId,
      repo: "hello-tako/roomagent",
      changedPaths: ["apps/web/src/app/users/[id]/page.tsx"],
    });
    expect(covered.decision).toBe("ALLOW");

    const prBody = JSON.stringify({ kind: "github_pr", repo: "hello-tako/roomagent" });
    const put = await artifactStub(org.id).put({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "w2_pr_art_put",
      roomId: room.id,
      artifactId: null,
      taskId: codeId,
      mediaType: "application/json",
      filename: "github-pr.json",
      checksum: await sha256Hex(prBody),
      bodyBase64: btoa(prBody),
    });
    expect(put.decision).toBe("ALLOW");

    const headSha = "c".repeat(40);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
       VALUES (?, '9002001', 'hello-tako', ?, NULL)`,
    )
      .bind(org.id, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
       VALUES (?, 'hello-tako/roomagent', '9002001', 'main', ?, ?)`,
    )
      .bind(org.id, org.createdByUserId, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO artifact_github_state
         (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable,
          lease_check, violation_paths_json, updated_at)
       VALUES (?, ?, 'hello-tako/roomagent', 88, ?, 'pending', 'open', 1, 'ok', '{"paths":[],"total":0}', ?)`,
    )
      .bind(put.artifactId, org.id, headSha, now)
      .run();

    const submitted = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "w2_submit_code",
      command: "submit",
      taskId: codeId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
      submittedHandoff: {
        kind: "github_pr",
        artifact_id: put.artifactId!,
        version: put.version!,
        sha256: put.sha256!,
        prHead: headSha,
      },
    });
    expect(submitted.decision).toBe("ALLOW");
    expect(submitted.state).toBe("REVIEW");

    await env.DB.prepare(
      `UPDATE artifact_github_state SET ci_state = 'success', review_state = 'merged', mergeable = 1
       WHERE org_id = ? AND artifact_id = ?`,
    )
      .bind(org.id, put.artifactId)
      .run();

    const merged = await taskStub(org.id).completeAfterGitHubMerge({
      orgId: org.id,
      taskId: codeId,
      artifactId: put.artifactId!,
      repo: "hello-tako/roomagent",
      headSha,
      actorType: "human",
      actorId: org.createdByUserId,
    });
    expect(merged.decision).toBe("ALLOW");
    expect(merged.state).toBe("COMPLETED");

    const leasesAfter = await taskStub(org.id).listLeases({ orgId: org.id, employeeId: worker.id });
    expect(leasesAfter.leases).toHaveLength(0);

    const childRow = await env.DB.prepare(
      `SELECT state, pause_reason FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, followupId)
      .first<{ state: string; pause_reason: string | null }>();
    expect(childRow).toEqual({ state: "QUEUED", pause_reason: null });
  });

  it("evaluates GitHub neutral/skipped check runs, commit statuses, and deduplicates latest runs", async () => {
    const sha = "d".repeat(40);
    const client = {
      request: async (_installationId: number | string, path: string) => {
        if (path.includes("/pulls/")) {
          return Response.json({ head: { sha }, base: { ref: "main" } });
        }
        if (path.includes("/protection/required_status_checks")) {
          return Response.json({ contexts: ["legacy-ci", "lint"], checks: [] });
        }
        if (path.includes("/check-runs")) {
          return Response.json({
            total_count: 3,
            check_runs: [
              { id: 1, name: "lint", status: "completed", conclusion: "failure", app: { id: 1 } },
              { id: 2, name: "lint", status: "completed", conclusion: "skipped", app: { id: 1 } },
              {
                id: 3,
                name: "optional",
                status: "completed",
                conclusion: "neutral",
                app: { id: 2 },
              },
            ],
          });
        }
        if (path.includes("/status")) {
          return Response.json({
            statuses: [{ context: "legacy-ci", state: "success" }],
          });
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };
    expect(await getPullRequestCiState(client, "1", "hello-tako/roomagent", 12, sha)).toBe(
      "success",
    );

    const failingStatusClient = {
      request: async (_installationId: number | string, path: string) => {
        if (path.includes("/pulls/")) {
          return Response.json({ head: { sha }, base: { ref: "main" } });
        }
        if (path.includes("/protection/required_status_checks")) {
          return new Response(null, { status: 404 });
        }
        if (path.includes("/check-runs")) {
          return Response.json({
            total_count: 1,
            check_runs: [{ id: 1, name: "lint", status: "completed", conclusion: "neutral" }],
          });
        }
        if (path.includes("/status")) {
          return Response.json({
            statuses: [{ context: "deploy-check", state: "error" }],
          });
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };
    expect(
      await getPullRequestCiState(failingStatusClient, "1", "hello-tako/roomagent", 12, sha),
    ).toBe("failure");
  });

  it("preserves RoomDO seq without undo when D1 projection fails and flushes outbox on alarm()", async () => {
    const { store, org } = await createStudio("W2 Room Outbox");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Speaker");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "Outbox Room", departmentId: null });
    const rStub = roomStub(org.id, room.id);
    await rStub.join({ ...owner, roomId: room.id, employeeId: worker.id });

    // Force D1 prepare() to throw during message append, proving DO keeps seq & retries in alarm().
    await runInDurableObject(rStub, async (instance, state) => {
      const typed = instance as unknown as {
        env: { DB: D1Database };
        postMessage: (cmd: Record<string, unknown>) => Promise<{ decision: string; seq: number }>;
      };
      const realDb = typed.env.DB;
      typed.env.DB = {
        prepare(sql: string) {
          if (sql.includes("room_sequences")) {
            return {
              bind() {
                return {
                  async run() {
                    throw new Error("D1_TRANSIENT_OUTAGE");
                  },
                };
              },
            };
          }
          return realDb.prepare(sql);
        },
      } as unknown as D1Database;
      try {
        const res = await typed.postMessage({
          orgId: org.id,
          roomId: room.id,
          actorType: "employee",
          actorId: worker.id,
          body: "Durable message despite D1 outage",
          idempotencyKey: "w2_room_outbox_msg1",
        });
        expect(res.decision).toBe("ALLOW");
        expect(res.seq).toBeGreaterThanOrEqual(2);
      } finally {
        typed.env.DB = realDb;
      }

      const pendingOutbox = state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM room_projection_outbox")
        .toArray()[0]?.c;
      expect(pendingOutbox).toBeGreaterThan(0);

      state.storage.sql.exec("UPDATE room_projection_outbox SET next_retry_at_ms = 0");
      await instance.alarm();

      const remainingOutbox = state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM room_projection_outbox")
        .toArray()[0]?.c;
      expect(remainingOutbox).toBe(0);
    });

    const seqRow = await env.DB.prepare(
      `SELECT seq FROM room_sequences WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ seq: number }>();
    expect(seqRow?.seq).toBeGreaterThanOrEqual(2);
  });

  it("auto-releases leases on CANCELLED/FAILED and enforces human-only resume from PAUSED", async () => {
    const { store, org } = await createStudio("W2 Lease Resume");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Worker");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "Cancel Room", departmentId: null });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: worker.id });

    const created = await taskStub(org.id).execute({
      ...owner,
      idempotencyKey: "w2_cancel_task_create",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Cancelable task",
      objective: "Release lease on cancel",
      roomId: room.id,
      dependsOn: [],
    });
    expect(created.decision).toBe("ALLOW");
    const taskId = created.taskId!;

    await taskStub(org.id).claim({
      orgId: org.id,
      employeeId: worker.id,
      taskId,
      idempotencyKey: "w2_cancel_claim",
    });
    await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "w2_cancel_ack",
      command: "ack",
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    const lease = await taskStub(org.id).acquireLease({
      orgId: org.id,
      employeeId: worker.id,
      taskId,
      repo: "hello-tako/roomagent",
      paths: ["src/**"],
      ttlS: 300,
      idempotencyKey: "w2_cancel_lease",
    });
    expect(lease.decision).toBe("ALLOW");

    const cancelled = await taskStub(org.id).execute({
      ...owner,
      idempotencyKey: "w2_cancel_cmd",
      command: "cancel",
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(cancelled.state).toBe("CANCELLED");
    expect(
      (await taskStub(org.id).listLeases({ orgId: org.id, employeeId: worker.id })).leases,
    ).toHaveLength(0);

    // Paused -> resume test
    const pausedTask = await taskStub(org.id).execute({
      ...owner,
      idempotencyKey: "w2_pause_task_create",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Paused task",
      objective: "Human-only resume",
      roomId: room.id,
      dependsOn: [],
    });
    const pid = pausedTask.taskId!;
    await runInDurableObject(taskStub(org.id), (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE tasks SET state = 'PAUSED', pause_reason = 'LOOP_GUARD', human_review_required = 1 WHERE id = ?",
        pid,
      );
    });
    const empResume = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "w2_emp_resume_deny",
      command: "resume",
      taskId: pid,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(empResume.decision).toBe("DENY");
    expect(empResume.reason).toBe("NO_PERMISSION");

    const mgrRole = await store.createRole(org.id, { code: "w2_resumer", name: "Resumer" });
    await store.assignPermission(org.id, mgrRole.id, "task.assign");
    await organizationStub(org.id).adoptRole({ ...owner, roleId: mgrRole.id });

    await runInDurableObject(taskStub(org.id), (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE tasks SET pause_reason = 'COMPENSATION_PENDING', human_review_required = 1 WHERE id = ?",
        pid,
      );
    });
    const compensationResume = await taskStub(org.id).execute({
      ...owner,
      idempotencyKey: "w2_compensation_resume_deny",
      command: "resume",
      taskId: pid,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(compensationResume.decision).toBe("DENY");
    expect(compensationResume.reason).toBe("COMPENSATION_RECONCILIATION_REQUIRED");
    expect(compensationResume.state).toBe("PAUSED");

    await runInDurableObject(taskStub(org.id), (_inst, state) => {
      state.storage.sql.exec("UPDATE tasks SET pause_reason = 'LOOP_GUARD' WHERE id = ?", pid);
    });

    const humanResume = await taskStub(org.id).execute({
      ...owner,
      idempotencyKey: "w2_human_resume_ok",
      command: "resume",
      taskId: pid,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(humanResume.decision).toBe("ALLOW");
    expect(humanResume.state).toBe("QUEUED");
  });

  it("uses R2.head() for metadataOnly reads and rejects inline read above MAX_ARTIFACT_BYTES", async () => {
    const { store, org } = await createStudio("W2 Artifact Read");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Uploader");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "Art Room", departmentId: null });
    await store.addRoomMember(org.id, room.id, worker.id);

    const body = "head-only metadata test payload";
    const put = await artifactStub(org.id).put({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "w2_art_head_put",
      roomId: room.id,
      artifactId: null,
      taskId: null,
      mediaType: "text/plain",
      filename: "note.txt",
      checksum: await sha256Hex(body),
      bodyBase64: btoa(body),
    });
    expect(put.decision).toBe("ALLOW");

    const meta = await artifactStub(org.id).read({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      artifactId: put.artifactId!,
      version: null,
      metadataOnly: true,
    });
    expect(meta.decision).toBe("ALLOW");
    expect(meta.bodyBase64).toBeNull();
    expect(meta.size).toBe(body.length);

    // Oversized artifact version cannot be read inline
    await runInDurableObject(artifactStub(org.id), (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE artifact_versions SET size = ? WHERE artifact_id = ?",
        MAX_ARTIFACT_BYTES + 1,
        put.artifactId!,
      );
    });
    const oversized = await artifactStub(org.id).read({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      artifactId: put.artifactId!,
      version: null,
      metadataOnly: false,
    });
    expect(oversized.decision).toBe("DENY");
    expect(oversized.reason).toBe("ARTIFACT_TOO_LARGE");
  });

  it("routes suffix queues in consumer.ts and rejects unknown queues", async () => {
    const mkMsg = (id: string) => ({
      id,
      timestamp: new Date(),
      attempts: 1,
      body: { bad: true },
      ack: vi.fn(),
      retry: vi.fn(),
    });
    const dlqMsg = mkMsg("msg_suffix_dlq_1");
    await handleQueue(
      {
        queue: "kumiro-staging-dead-letter",
        messages: [dlqMsg],
        retryAll: vi.fn(),
        ackAll: vi.fn(),
      } as unknown as MessageBatch<unknown>,
      env,
    );
    expect(dlqMsg.ack).toHaveBeenCalledOnce();

    const unknownMsg = mkMsg("msg_unknown_queue_1");
    await handleQueue(
      {
        queue: "completely-unrelated-queue",
        messages: [unknownMsg],
        retryAll: vi.fn(),
        ackAll: vi.fn(),
      } as unknown as MessageBatch<unknown>,
      env,
    );
    expect(unknownMsg.retry).toHaveBeenCalledOnce();
  });

  it("reconciles stale D1 projections and prunes expired platform_rate_window rows in sweepRecovery()", async () => {
    const now = Date.now();
    const staleWindow = Math.floor(now / 60000) - 200;
    const freshWindow = Math.floor(now / 60000);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR REPLACE INTO platform_rate_window (bucket, window, hits) VALUES (?, ?, 3)",
      ).bind("w2_stale_bucket", staleWindow),
      env.DB.prepare(
        "INSERT OR REPLACE INTO platform_rate_window (bucket, window, hits) VALUES (?, ?, 1)",
      ).bind("w2_fresh_bucket", freshWindow),
    ]);

    const res = await sweepRecovery(env, now);
    expect(res).toMatchObject({ examined: expect.any(Number), changed: expect.any(Number) });

    const staleRow = await env.DB.prepare(
      "SELECT hits FROM platform_rate_window WHERE bucket = 'w2_stale_bucket'",
    ).first<{ hits: number }>();
    const freshRow = await env.DB.prepare(
      "SELECT hits FROM platform_rate_window WHERE bucket = 'w2_fresh_bucket'",
    ).first<{ hits: number }>();
    expect(staleRow).toBeNull();
    expect(freshRow?.hits).toBe(1);
  });
});
