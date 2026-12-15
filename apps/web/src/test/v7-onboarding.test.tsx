import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { I18nProvider } from "../shared/i18n";
import Studio from "../v7/Studio";
import { mountHost } from "./react-host";

vi.mock("../v7/Room", () => ({ default: () => <p>Opened room</p> }));
const room = { id: "placeholder-room", name: "placeholder-name" };
const agent = { id: "placeholder-agent", display_name: "placeholder-seat", status: "active" };
const url = `/app/rooms/${room.id}`;
const retry = "Couldn’t load · Retry";
const page = (items: unknown[], next_cursor: string | null = null) =>
  Response.json({ items, next_cursor });
const rooms = vi.fn(() => page([]));
const seats = vi.fn(() => page([]));
const post = vi.fn<(path: string, init: RequestInit) => Response>((path) =>
  Response.json(path === "/rooms" ? room : agent),
);
const detail = vi.fn(() => Response.json({ room, members: [], presence: [] }));
const storage = new Map<string, string>();
let host: ReturnType<typeof mountHost>;
function Location() {
  return <p>{useLocation().pathname}</p>;
}
async function open(path = "/app/onboarding") {
  if (host) await act(() => host.root.unmount());
  host = mountHost();
  Object.assign(window, {
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  await act(async () => {
    host.root.render(
      <MemoryRouter initialEntries={[path]}>
        <I18nProvider>
          <Location />
          <Routes>
            <Route path="/app/onboarding" element={<Studio />} />
            <Route path="/app/rooms/:roomId?" element={<Studio />} />
            <Route path="/app/rooms/:roomId/connect" element={<Studio />} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
  return host.container;
}

beforeEach(() => {
  storage.clear();
  vi.resetAllMocks();
  saveSession({
    orgId: "placeholder-org",
    token: "placeholder-session",
    expiresAt: "2099-01-01",
    workspaces: [],
    user: {
      id: "placeholder-user",
      display_name: "placeholder-name",
      email: "placeholder-email",
      provider: "github",
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname.replace("/orgs/placeholder-org", "");
      if (init.method === "POST") return post(path, init);
      if (path === "/rooms") return rooms();
      if (path === "/employees") return seats();
      if (path === `/rooms/${room.id}`) return detail();
      throw new Error(`Unexpected request ${path}`);
    }),
  );
});
afterEach(async () => {
  await act(() => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
});

it("redirects signed-in onboarding to the existing room on each reload without writes", async () => {
  rooms.mockImplementation(() => page([room]));
  for (const path of ["/app/onboarding", "/app/onboarding/"]) {
    const view = await open(path);
    expect(view.text()).toContain(url);
    expect(view.text()).toContain("Opened room");
  }
  expect(seats).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it("blocks creation on a later room page error, then offers the complete directory", async () => {
  rooms
    .mockReturnValueOnce(page([room], "placeholder-cursor"))
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(page([room], "placeholder-cursor"))
    .mockReturnValueOnce(page([{ id: "placeholder-second", name: "placeholder-other" }]));
  const view = await open();
  expect(view.text()).not.toContain("Connect an agent");
  await view.click(retry);
  expect(view.text()).toContain("Choose a room");
  expect(view.text()).toContain("placeholder-other");
  expect(post).not.toHaveBeenCalled();
});

it("requires an explicit choice among multiple seats and blocks incomplete lists", async () => {
  seats
    .mockReturnValueOnce(page([agent], "placeholder-cursor"))
    .mockReturnValueOnce(new Response(null, { status: 500 }))
    .mockReturnValueOnce(page([agent, { ...agent, id: "placeholder-other" }]));
  const view = await open();
  expect(view.text()).not.toContain("Claude");
  await view.click(retry);
  expect(view.text()).toContain("placeholder-other");
  expect(view.button("Claude").attributes).toHaveProperty("disabled");
  expect(post).not.toHaveBeenCalled();
});

it("reuses an agent from a later page when the first room is missing", async () => {
  seats
    .mockReturnValueOnce(page([], "placeholder-next"))
    .mockReturnValueOnce(page([agent]))
    .mockImplementation(() => page([agent]));
  const view = await open();
  expect(view.text()).toContain(agent.display_name);
  await view.click("Claude");
  expect(view.text()).toContain(`${url}/connect`);
  expect(post.mock.calls.map(([path]) => path)).toEqual(["/rooms", `/rooms/${room.id}/members`]);
  expect(JSON.parse(String(post.mock.calls[1]?.[1].body))).toEqual({ employee_id: agent.id });
});

it("rechecks the directory after an ambiguous room write and avoids another POST", async () => {
  post.mockImplementationOnce(() => {
    throw new Error("placeholder-disconnected");
  });
  const view = await open();
  await view.click("Claude");
  expect(view.text()).toContain("Try again");
  rooms.mockReturnValueOnce(page([room]));
  await view.click("Claude");
  expect(view.text()).toContain("Opened room");
  expect(post).toHaveBeenCalledTimes(1);
});

it("retries just membership after partial creation, then switches apps without spending another seat", async () => {
  post
    .mockReturnValueOnce(Response.json(room))
    .mockReturnValueOnce(Response.json(agent))
    .mockReturnValueOnce(Response.json({}))
    .mockReturnValueOnce(Response.json({}))
    .mockReturnValueOnce(new Response(null, { status: 503 }));
  const view = await open();
  await view.click("Claude");
  expect(view.text()).toContain("Try again");
  await view.click("Claude");
  await view.click("← Choose another app");
  await view.click("ChatGPT");
  expect(view.text()).toContain(agent.display_name);
  expect(post.mock.calls.map(([path]) => path)).toEqual([
    "/rooms",
    "/employees",
    `/employees/${agent.id}/roles`,
    `/employees/${agent.id}/runtime-bindings`,
    `/rooms/${room.id}/members`,
    `/rooms/${room.id}/members`,
  ]);
});

it("keeps Safari translation opt-out consistently on the Studio root", async () => {
  const view = await open();
  const optedOut = view.all().filter((node) => node.attributes.translate === "no");
  expect(optedOut.map((node) => node.attributes.class)).toEqual(["v7 notranslate"]);
  expect(view.all().filter((node) => node.attributes.translate === "yes")).toEqual([]);
});

it.each(["getter", "write"])(
  "connects with a blocked storage %s and reuses the mounted retry key",
  async (phase) => {
    const view = await open();
    const blocked = () => {
      throw new Error("Storage blocked");
    };
    if (phase === "getter") Object.defineProperty(window, "sessionStorage", { get: blocked });
    else window.sessionStorage.setItem = blocked;
    post.mockImplementationOnce(blocked);
    await view.click("Claude");
    expect(view.text()).toContain("Try again");
    await view.click("Claude");
    expect(view.text()).toContain(`${url}/connect`);
    const keys = post.mock.calls
      .filter(([path]) => path === "/rooms")
      .map(([, init]) => new Headers(init.headers).get("x-idempotency-key"));
    expect(keys[0]).toBeTruthy();
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(post.mock.calls.at(-1)?.[0]).toBe(`/rooms/${room.id}/members`);
  },
);

it.each(["read", "cleanup"])(
  "keeps connecting when storage fails during resume %s",
  async (phase) => {
    seats.mockImplementation(() => page([agent]));
    const view = await open(`${url}/connect`);
    const slot = `kumiro.connect.placeholder-org.${room.id}.agent`;
    storage.set(slot, "pending-key");
    storage.set(`${slot}.id`, agent.id);
    if (phase === "read") {
      window.sessionStorage.getItem = (key) => {
        if (key === `${slot}.id`) throw new Error("Storage blocked");
        return storage.get(key) ?? null;
      };
    } else {
      window.sessionStorage.removeItem = () => {
        throw new Error("Storage blocked");
      };
    }
    await view.click("Claude");
    expect(post.mock.calls.map(([path]) => path)).toEqual([
      ...(phase === "cleanup"
        ? [`/employees/${agent.id}/roles`, `/employees/${agent.id}/runtime-bindings`]
        : []),
      `/rooms/${room.id}/members`,
    ]);
  },
);

it("resumes only the partially prepared agent after a reload", async () => {
  post
    .mockReturnValueOnce(Response.json(room))
    .mockReturnValueOnce(Response.json(agent))
    .mockReturnValueOnce(new Response(null, { status: 503 }));
  const initial = await open();
  await initial.click("Claude");
  expect(initial.text()).toContain("Try again");
  seats.mockImplementation(() => page([agent]));
  await (await open(`${url}/connect`)).click("Claude");
  const rolePath = `/employees/${agent.id}/roles`;
  expect(post.mock.calls.map(([path]) => path)).toEqual([
    "/rooms",
    "/employees",
    rolePath,
    rolePath,
    `/employees/${agent.id}/runtime-bindings`,
    `/rooms/${room.id}/members`,
  ]);
  const keys = post.mock.calls
    .filter(([path]) => path === rolePath)
    .map(([, init]) => new Headers(init.headers).get("x-idempotency-key"));
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

it("recovers an unjoined agent in an empty room after reload", async () => {
  rooms.mockImplementation(() => page([room]));
  seats.mockImplementation(() => page([agent]));
  expect((await open()).text()).toContain("Opened room");
  const view = await open(`${url}/connect`);
  await view.click("Claude");
  expect(view.text()).toContain(agent.display_name);
  expect(post.mock.calls.map(([path]) => path)).toEqual([`/rooms/${room.id}/members`]);
});

it("retains a pending room key when reloading before the room is visible", async () => {
  post.mockImplementationOnce(() => {
    throw new Error("placeholder-disconnected");
  });
  await (await open()).click("Claude");
  await (await open()).click("Claude");
  const keys = post.mock.calls
    .filter(([path]) => path === "/rooms")
    .map(([, init]) => new Headers(init.headers).get("x-idempotency-key"));
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

it("offers a link back to the directory for a missing room", async () => {
  detail.mockReturnValueOnce(new Response(null, { status: 404 }));
  const view = await open(url);
  expect(view.all().find((node) => node.text() === "Back to rooms")?.attributes.href).toBe(
    "/app/rooms",
  );
});
