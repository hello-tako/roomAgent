import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { installationIdValid, repoNameValid, RepoConnection } from "./RepoConnection";
import { OnboardingWizardPage, connectionCommands } from "../pages/OnboardingWizardPage";
import { AuthPages } from "../pages/AuthPages";
describe("invite-only workspace setup", () => {
  it("rejects URLs, malformed/absent identifiers and shell-like values", () => {
    expect(repoNameValid("sample-org/work.space")).toBe(true);
    for (const invalid of [
      "org",
      "org/../project",
      "org/..",
      "org/.",
      "https://example.invalid/path",
      "x/y;open",
      " org/name",
      "-org/name",
      "org/",
    ])
      expect(repoNameValid(invalid)).toBe(false);
    expect(installationIdValid("1024")).toBe(true);
    for (const invalid of ["", "0", "-1", "123.4", "ghp_fake", "0x10", "1e4"])
      expect(installationIdValid(invalid)).toBe(false);
  });
  it("only offers active verified repos, and never offers linking for a non-owner", () => {
    const qc = new QueryClient();
    qc.setQueryData(["linked-repos", "org"], {
      repositories: [
        {
          repo_full_name: "example/active",
          installation_id: "1",
          installation_revoked: 0,
          default_branch: "main",
        },
        {
          repo_full_name: "example/old",
          installation_id: "1",
          installation_revoked: 1,
          default_branch: "main",
        },
      ],
    });
    const html = renderToStaticMarkup(
      h(
        QueryClientProvider,
        { client: qc },
        h(RepoConnection, { orgId: "org", canLink: false, onSelect: () => undefined }),
      ),
    );
    expect(html).toContain("Use example/active");
    expect(html).not.toContain("Use example/old");
    expect(html).not.toContain("GitHub installation ID");
    expect(html).toContain("revoked");
  });
  it("disables public signup and password reset without asking for credentials", () => {
    for (const view of ["signup", "forgot-password"] as const) {
      const html = renderToStaticMarkup(
        h(
          MemoryRouter,
          {},
          h(AuthPages, { view, sessionExpired: false, onSignedIn: () => undefined }),
        ),
      );
      expect(html).toContain("Hiện chỉ dùng theo lời mời");
      expect(html).not.toMatch(/<input|type="password"/);
      expect(html).toContain('href="/login"');
    }
  });
  it("does not expose join controls before the verified workspace step", () => {
    const qc = new QueryClient(),
      html = renderToStaticMarkup(
        h(
          MemoryRouter,
          {},
          h(
            QueryClientProvider,
            { client: qc },
            h(OnboardingWizardPage, {
              orgId: "a",
              me: undefined,
              rooms: [],
              employees: [],
              onOpenJoinWithPreset: () => undefined,
            }),
          ),
        ),
      );
    expect(html).toContain("STEP 1 / 5");
    expect(html).toContain("Loading verified organization");
    expect(html).toContain('disabled=""');
    expect(html).not.toContain("Generate one-time join code");
  });
  it("prints only endpoint registration commands for three CLIs", () => {
    const url = "https://api.example.invalid/mcp",
      commands = connectionCommands(url);
    expect(commands.map((c) => c.name)).toEqual(["Claude Code", "Codex", "Gemini CLI"]);
    for (const c of commands) {
      expect(c.command).toContain(url);
      expect(c.command).not.toMatch(/bearer|join.code|--trust|--header|token/i);
    }
  });
});
