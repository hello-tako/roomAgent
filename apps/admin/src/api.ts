declare const __KUMIRO_ORIGINS__: { API_URL: string } | undefined;

const apiBase = import.meta.env.PROD
  ? (__KUMIRO_ORIGINS__ as { API_URL: string }).API_URL
  : typeof __KUMIRO_ORIGINS__ !== "undefined"
    ? __KUMIRO_ORIGINS__.API_URL
    : "http://127.0.0.1:8787";
export type Fetcher = typeof fetch;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly serverMessage?: string,
  ) {
    super("Operations request failed");
  }
  get denied() {
    return this.status === 401 || this.status === 403;
  }
}

export function adminApi(request: Fetcher = fetch) {
  const send = async (route: string, init: RequestInit = {}) => {
    // Paths are app-generated; fixed origin, no cross-origin redirect or token storage.
    const response = await request(apiBase + "/admin/" + route, {
      ...init,
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json", ...init.headers },
    });
    if (!response.ok) {
      let code: string | undefined;
      let serverMessage: string | undefined;
      if (typeof response.text === "function") {
        try {
          const text = await response.text();
          if (text) {
            const parsed: unknown = JSON.parse(text);
            if (isRow(parsed) && isRow(parsed.error)) {
              if (typeof parsed.error.code === "string" && parsed.error.code.trim()) {
                code = parsed.error.code.trim();
              }
              if (typeof parsed.error.message === "string" && parsed.error.message.trim()) {
                serverMessage = parsed.error.message.trim();
              }
            }
          }
        } catch {
          /* Non-JSON error bodies retain undefined code/serverMessage. */
        }
      }
      throw new ApiError(response.status, code, serverMessage);
    }
    return response;
  };
  return {
    async authorize(signal?: AbortSignal) {
      const result: unknown = await (await send("me", { signal })).json();
      if (!isRow(result) || result.permission !== "platform.admin") throw new ApiError(403);
    },
    async get(route: string, signal?: AbortSignal): Promise<unknown> {
      return (await send(route, { signal })).json();
    },
    async change(route: string, body: Record<string, unknown>, key: string): Promise<unknown> {
      const r = await send(route, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-idempotency-key": key },
        body: JSON.stringify(body),
      });
      if (r.status === 204) return undefined;
      if (!(r.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
        throw new Error("Change not confirmed");
      const text = await r.text();
      return text ? (JSON.parse(text) as unknown) : undefined;
    },
    async patch(route: string, body: Record<string, unknown>, key?: string): Promise<unknown> {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (key) headers["x-idempotency-key"] = key;
      const r = await send(route, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
      if (r.status === 204) return undefined;
      if (!(r.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
        throw new Error("Change not confirmed");
      const text = await r.text();
      return text ? (JSON.parse(text) as unknown) : undefined;
    },
    async remove(route: string, key: string): Promise<unknown> {
      const r = await send(route, {
        method: "DELETE",
        headers: { "x-idempotency-key": key },
      });
      if (r.status === 204) return undefined;
      if (!(r.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
        throw new Error("Change not confirmed");
      const text = await r.text();
      return text ? (JSON.parse(text) as unknown) : undefined;
    },
    async csv() {
      const response = await send("waitlist.csv", { headers: { Accept: "text/csv" } });
      if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/csv"))
        throw new Error("Invalid CSV response");
      return response.blob();
    },
  };
}

export const api = adminApi();
export type Row = Record<string, unknown>;
export function isRow(item: unknown): item is Row {
  return typeof item === "object" && item !== null && !Array.isArray(item);
}
export function rowList(data: unknown): Row[] {
  if (!isRow(data) || !Array.isArray(data.items) || !data.items.every(isRow))
    throw new Error("Invalid list");
  return data.items;
}
export function overviewData(data: unknown) {
  if (!isRow(data) || !isRow(data.tasks_by_state)) throw new Error("Invalid overview");
  const count = (n: unknown) => {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
      throw new Error("Invalid count");
    return n;
  };
  return {
    orgs: count(data.orgs),
    rooms: count(data.rooms),
    agents: count(data.online_agents),
    errors: count(data.errors_24h),
    states: Object.entries(data.tasks_by_state)
      .map(([name, n]) => ({ name, count: count(n) }))
      .sort((a, b) => b.count - a.count),
  };
}
export function str(row: Row, key: string): string {
  const v = row[key];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}
export function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : value === 1 ? true : value === 0 ? false : null;
}
export function humanize(s: string) {
  return s
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase());
}
