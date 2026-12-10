import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const BridgeSessionSchema = z.object({
  url: z.string().url(),
  employee_id: z.string().min(1),
  bearer: z.string().regex(/^[0-9a-f]{64}$/),
  org_id: z.string().min(1),
  room_ids: z.array(z.string().min(1)),
  role: z.string().min(1),
  display_name: z.string().min(1),
  joined_at: z.string().min(1),
});

export type BridgeSession = z.infer<typeof BridgeSessionSchema>;

const PersistedTaskSchema = z.object({
  taskId: z.string().min(1),
  roomId: z.string().min(1),
  title: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  leaseId: z.string().min(1).nullable(),
  repo: z.string().min(1),
  paths: z.array(z.string().min(1)),
  status: z.enum(["running", "submitted", "completed", "failed"]),
  artifactId: z.string().min(1).optional(),
  prUrl: z.string().min(1).optional(),
  prNumber: z.number().int().positive().optional(),
  updatedAt: z.string().min(1),
});

export type PersistedTaskRecord = z.infer<typeof PersistedTaskSchema>;

const BridgeStateSchema = z.object({
  cursorByRoom: z.record(z.string(), z.number().int().min(0)),
  streamSeq: z.number().int().min(0).optional(),
  tasks: z.record(z.string(), PersistedTaskSchema),
});

export type BridgeState = z.infer<typeof BridgeStateSchema>;

function ensureParentDir(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function writeSecureJson(filePath: string, data: unknown): void {
  ensureParentDir(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, encoding: "utf8" });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

export function saveSession(sessionPath: string, session: BridgeSession): void {
  const validated = BridgeSessionSchema.parse(session);
  writeSecureJson(sessionPath, validated);
}

export function loadSession(sessionPath: string): BridgeSession | null {
  if (!existsSync(sessionPath)) {
    return null;
  }
  const raw = readFileSync(sessionPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Session file is corrupted JSON: ${sessionPath}`);
  }
  const result = BridgeSessionSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Session file schema is invalid: ${sessionPath}`);
  }
  return result.data;
}

export function deleteSession(sessionPath: string): boolean {
  if (!existsSync(sessionPath)) {
    return false;
  }
  unlinkSync(sessionPath);
  return true;
}

export function emptyBridgeState(): BridgeState {
  return { cursorByRoom: {}, tasks: {} };
}

export function loadState(statePath: string): BridgeState {
  if (!existsSync(statePath)) {
    return emptyBridgeState();
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    const validated = BridgeStateSchema.safeParse(parsed);
    if (validated.success) {
      return validated.data;
    }
  } catch {
    // Fall back to empty state if state file is unreadable.
  }
  return emptyBridgeState();
}

export function saveState(statePath: string, state: BridgeState): void {
  writeSecureJson(statePath, state);
}
