import { describe, expect, it } from "vitest";
import { cleanupOrgArtifacts } from "../src/w1-privacy";

type Listed = { objects: Array<{ key: string }>; truncated: boolean; cursor?: string };

function fakeBucket(pages: Listed[], failAt?: number): R2Bucket {
  let listCalls = 0;
  return {
    list: async () => {
      if (failAt === listCalls) throw new Error("list failed");
      return pages[Math.min(listCalls++, pages.length - 1)];
    },
    delete: async (keys: string[]) => {
      if (keys.some((key) => key === "delete-fails")) throw new Error("delete failed");
    },
  } as unknown as R2Bucket;
}

describe("W1 tenant deletion R2 cleanup", () => {
  it("paginates past 10,000 objects and verifies all tenant prefixes are empty", async () => {
    const deleted: string[] = [];
    const listedPrefixes: string[] = [];
    let calls = 0;
    const bucket = {
      list: async (options?: { prefix?: string }): Promise<Listed> => {
        listedPrefixes.push(options?.prefix ?? "");
        calls += 1;
        if (calls === 1) {
          return {
            objects: Array.from({ length: 1000 }, (_, i) => ({ key: `k-${i}` })),
            truncated: true,
            cursor: "next-1",
          };
        }
        if (calls <= 11) {
          return {
            objects: Array.from({ length: 1000 }, (_, i) => ({ key: `k-${calls}-${i}` })),
            truncated: calls < 11,
            cursor: calls < 11 ? `next-${calls}` : undefined,
          };
        }
        return { objects: [], truncated: false };
      },
      delete: async (keys: string[]) => {
        deleted.push(...keys);
      },
    } as unknown as R2Bucket;

    await cleanupOrgArtifacts(bucket, "org_test");
    expect(deleted.length).toBeGreaterThan(10_000);
    expect(new Set(listedPrefixes)).toEqual(
      new Set(["org/org_test/", "w3-media/org_test/", "w3-collab/org_test/"]),
    );
    expect(calls).toBe(16); // 11 pages + verification, then one list + verification per remaining prefix
  });

  it("fails closed on list/delete errors so a caller can retry", async () => {
    await expect(
      cleanupOrgArtifacts(
        fakeBucket([{ objects: [{ key: "delete-fails" }], truncated: false }]),
        "org_test",
      ),
    ).rejects.toThrow("delete failed");

    await expect(
      cleanupOrgArtifacts(
        fakeBucket([{ objects: [], truncated: true, cursor: "same" }]),
        "org_test",
      ),
    ).rejects.toThrow("R2_LIST_CURSOR_INVALID");
  });
});
