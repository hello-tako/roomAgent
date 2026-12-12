import { afterEach, expect, it, vi } from "vitest";
import { createTask } from "./api";
vi.mock("./session", () => ({ getHuman: () => ({ token: "fixture" }) }));
afterEach(() => vi.unstubAllGlobals());
it("submits the artifact-approval completion policy required by the API", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  await createTask("org", { title: "Draft", objective: "Write", roomId: "r", assigneeId: null });
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).completion_policy).toBe(
    "ARTIFACT_APPROVED",
  );
});
