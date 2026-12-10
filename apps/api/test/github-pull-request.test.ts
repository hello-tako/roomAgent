import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/github-client";
import { fetchGitHubPullRequestDiff } from "../src/github-pull-request";

function pullRequest(changedFiles: number, fork = false) {
  return {
    number: 42,
    base: { repo: { full_name: "hello-tako/roomAgent" } },
    head: {
      sha: "a".repeat(40),
      repo: { full_name: fork ? "someone/roomAgent" : "hello-tako/roomAgent", fork },
    },
    changed_files: changedFiles,
    mergeable: true,
  };
}

function files(count: number, offset = 0): Array<{ filename: string; previous_filename?: string }> {
  return Array.from({ length: count }, (_, index) => ({
    filename: `src/file-${offset + index}.ts`,
  }));
}

describe("GitHub pull request diff fetch", () => {
  it("paginates GitHub REST file results and includes both paths of a rename", async () => {
    const calls: string[] = [];
    const token = `ghs_${crypto.randomUUID()}`;
    const fetcher: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const parsedUrl = new URL(url);
      if (url.endsWith("/access_tokens")) {
        return Response.json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (url.endsWith("/pulls/42")) return Response.json(pullRequest(101));
      if (
        parsedUrl.pathname.endsWith("/pulls/42/files") &&
        parsedUrl.searchParams.get("page") === "1"
      ) {
        const page = files(100);
        page[0] = { filename: "src/new-name.ts", previous_filename: "src/old-name.ts" };
        return Response.json(page);
      }
      if (
        parsedUrl.pathname.endsWith("/pulls/42/files") &&
        parsedUrl.searchParams.get("page") === "2"
      ) {
        return Response.json(files(1, 100));
      }
      throw new Error(`Unexpected GitHub REST request: ${url}`);
    };
    const { GITHUB_APP_PRIVATE_KEY } = await generatePrivateKey();
    const configuredClient = new GitHubClient(
      {
        GITHUB_APP_ID: `${Date.now()}32`,
        GITHUB_APP_PRIVATE_KEY,
        GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
      },
      fetcher,
    );
    const result = await fetchGitHubPullRequestDiff(
      configuredClient,
      "17",
      "Hello-Tako/RoomAgent",
      42,
    );
    expect(result).toMatchObject({
      repoFullName: "hello-tako/roomagent",
      prNumber: 42,
      headSha: "a".repeat(40),
      mergeable: true,
      fileCount: 101,
    });
    expect(result.changedPaths).toContain("src/old-name.ts");
    expect(result.changedPaths).toContain("src/new-name.ts");
    expect(calls.filter((call) => call.includes("/pulls/42/files"))).toHaveLength(2);
  });

  it("rejects forks and pull requests larger than 3000 files before reading file pages", async () => {
    let details = pullRequest(3001);
    const calls: string[] = [];
    const client = {
      request: async (_installationId: string, path: string) => {
        calls.push(path);
        if (path.endsWith("/pulls/42")) return Response.json(details);
        return Response.json([]);
      },
    };
    await expect(
      fetchGitHubPullRequestDiff(client, "17", "hello-tako/roomagent", 42),
    ).rejects.toMatchObject({
      code: "PR_TOO_LARGE",
    });
    expect(calls).toHaveLength(1);

    details = pullRequest(1, true);
    calls.length = 0;
    await expect(
      fetchGitHubPullRequestDiff(client, "17", "hello-tako/roomagent", 42),
    ).rejects.toMatchObject({
      code: "FORK_PR_UNSUPPORTED",
    });
    expect(calls).toHaveLength(1);
  });
});

async function generatePrivateKey(): Promise<{ GITHUB_APP_PRIVATE_KEY: string }> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: Uint8Array.from([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  let binary = "";
  for (const byte of der) binary += String.fromCharCode(byte);
  const base64 =
    btoa(binary)
      .match(/.{1,64}/g)
      ?.join("\n") ?? btoa(binary);
  return {
    GITHUB_APP_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----`,
  };
}
