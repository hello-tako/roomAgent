import { listEmployees, listTasks, requestJson } from "../api/kumiro";
import { queryKg } from "../api/v10";
import { searchRoomMemory } from "../api/v9";
import { CONSOLE_URL } from "../shared/constants";

export type OmniHitGroup = "Tasks" | "Artifacts & Docs" | "Memory & KG" | "Agents";

export interface OmniSearchHit {
  id: string;
  label: string;
  subtitle?: string;
  group: OmniHitGroup;
  to: string;
  shortcut?: string;
}

export async function searchConsoleAcrossRooms(params: {
  orgId: string;
  activeRoomId: string;
  query: string;
}): Promise<OmniSearchHit[]> {
  const q = params.query.trim();
  if (!params.orgId || q.length < 2) return [];
  const lower = q.toLowerCase();
  const hits: OmniSearchHit[] = [];

  const [tasksRes, employeesRes, memRes, kgRes, artifactsRes] = await Promise.allSettled([
    listTasks(params.orgId),
    listEmployees(params.orgId),
    params.activeRoomId
      ? searchRoomMemory(params.orgId, params.activeRoomId, q, { limit: 6 })
      : Promise.resolve({ notes: [], count: 0 }),
    params.activeRoomId
      ? queryKg(params.orgId, params.activeRoomId, { q, include_inherited: true })
      : Promise.resolve({ nodes: [], edges: [], conflicts: [] }),
    requestJson<{
      items?: Array<Record<string, unknown>>;
      artifacts?: Array<Record<string, unknown>>;
    }>(`/orgs/${encodeURIComponent(params.orgId)}/artifacts`),
  ]);

  if (tasksRes.status === "fulfilled") {
    for (const task of tasksRes.value.items) {
      if (
        task.title.toLowerCase().includes(lower) ||
        task.id.toLowerCase().includes(lower) ||
        task.state.toLowerCase().includes(lower)
      ) {
        hits.push({
          id: `task-${task.id}`,
          label: task.title,
          subtitle: `${task.state} · ${task.id}`,
          group: "Tasks",
          to: task.room_id
            ? `${CONSOLE_URL}/rooms/${task.room_id}?stage=tasks`
            : `${CONSOLE_URL}/tasks`,
        });
      }
      if (hits.filter((h) => h.group === "Tasks").length >= 4) break;
    }
  }

  if (artifactsRes.status === "fulfilled") {
    const list = Array.isArray(artifactsRes.value.artifacts)
      ? artifactsRes.value.artifacts
      : Array.isArray(artifactsRes.value.items)
        ? artifactsRes.value.items
        : [];
    for (const raw of list) {
      const itemRoomId = typeof raw.room_id === "string" ? raw.room_id : "";
      if (params.activeRoomId && itemRoomId && itemRoomId !== params.activeRoomId) {
        continue;
      }
      const id = typeof raw.id === "string" ? raw.id : "";
      const title =
        typeof raw.title === "string"
          ? raw.title
          : typeof raw.filename === "string"
            ? raw.filename
            : typeof raw.name === "string"
              ? raw.name
              : typeof raw.path === "string"
                ? raw.path
                : "";
      const kind =
        typeof raw.kind === "string"
          ? raw.kind
          : typeof raw.media_type === "string"
            ? raw.media_type
            : "artifact";
      if (!title) continue;
      if (title.toLowerCase().includes(lower) || kind.toLowerCase().includes(lower)) {
        const targetRoomId = params.activeRoomId || itemRoomId;
        hits.push({
          id: `art-${id || title}`,
          label: title,
          subtitle: `Artifact · ${kind}`,
          group: "Artifacts & Docs",
          to: targetRoomId
            ? `${CONSOLE_URL}/rooms/${targetRoomId}?stage=live`
            : `${CONSOLE_URL}/collab`,
        });
      }
      if (hits.filter((h) => h.group === "Artifacts & Docs").length >= 4) break;
    }
  }

  if (memRes.status === "fulfilled") {
    for (const note of memRes.value.notes.slice(0, 3)) {
      hits.push({
        id: `mem-${note.id}`,
        label: note.title || note.key,
        subtitle: `Memory · ${note.value.slice(0, 64)}`,
        group: "Memory & KG",
        to: params.activeRoomId
          ? `${CONSOLE_URL}/rooms/${params.activeRoomId}?stage=memory`
          : `${CONSOLE_URL}/rooms`,
      });
    }
  }

  if (kgRes.status === "fulfilled") {
    for (const node of kgRes.value.nodes.slice(0, 4)) {
      if (
        node.title.toLowerCase().includes(lower) ||
        node.key_slug.toLowerCase().includes(lower) ||
        node.content.toLowerCase().includes(lower) ||
        node.kind.toLowerCase().includes(lower)
      ) {
        hits.push({
          id: `kg-${node.id}`,
          label: node.title,
          subtitle: `KG ${node.kind} · ${node.scope_level}`,
          group: "Memory & KG",
          to: params.activeRoomId
            ? `${CONSOLE_URL}/rooms/${params.activeRoomId}?stage=kg`
            : `${CONSOLE_URL}/rooms`,
        });
      }
    }
  }

  if (employeesRes.status === "fulfilled") {
    for (const emp of employeesRes.value.items) {
      if (
        emp.display_name.toLowerCase().includes(lower) ||
        emp.id.toLowerCase().includes(lower) ||
        emp.status.toLowerCase().includes(lower)
      ) {
        hits.push({
          id: `agent-${emp.id}`,
          label: emp.display_name,
          subtitle: `Agent · ${emp.status}`,
          group: "Agents",
          to: `${CONSOLE_URL}/agents`,
        });
      }
      if (hits.filter((h) => h.group === "Agents").length >= 4) break;
    }
  }

  return hits;
}
