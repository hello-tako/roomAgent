import { deepStrictEqual } from "node:assert";
import { test } from "node:test";
import { backendPaths } from "./check-backend-scope.mjs";
test("durable object changes count as backend, unlike web and design changes", () => {
  deepStrictEqual(
    backendPaths([
      "apps/web/src/App.tsx",
      "durable-objects/room/src/room-do.ts",
      "docs/design/test.md",
    ]),
    ["durable-objects/room/src/room-do.ts"],
  );
});
