import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLANS,
  formatStorageBytes,
  formatUsd,
  type PlanTier,
} from "../../../../packages/domain/src/plans";
import HomeBelowFold from "../landing/HomeBelowFold";
import { PricingPage } from "../landing/SatellitePages";
import { PRICING_NUMBERS } from "../shared/constants";
import { I18nProvider, type Locale } from "../shared/i18n";
import { mountHost, type Host } from "./react-host";

// React DOM checks for input event support once, before mountHost installs the test DOM.
vi.hoisted(() => {
  const document = {
    oninput: null,
    createElement: () => ({ style: {} }),
    querySelector: () => null,
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

vi.mock("../landing/ScrollStorytelling", () => ({
  LandingBelowFold: () => null,
}));

const LOCALES: ReadonlyArray<{
  locale: Locale;
  monthlyLabel: string;
  yearlyLabel: string;
  includedLabel: string;
  notIncludedLabel: string;
  unlimitedLabel: string;
  minSeatsPattern: RegExp;
}> = [
  {
    locale: "en",
    monthlyLabel: "Monthly",
    yearlyLabel: "Yearly",
    includedLabel: "Included",
    notIncludedLabel: "Not included",
    unlimitedLabel: "Unlimited",
    minSeatsPattern: new RegExp(`Min ${PLANS.team.minSeats} seats`),
  },
  {
    locale: "vi",
    monthlyLabel: "Theo tháng",
    yearlyLabel: "Theo năm",
    includedLabel: "Có sẵn",
    notIncludedLabel: "Không bao gồm",
    unlimitedLabel: "Không giới hạn",
    minSeatsPattern: new RegExp(`Tối thiểu ${PLANS.team.minSeats} seat`),
  },
  {
    locale: "ja",
    monthlyLabel: "月払い",
    yearlyLabel: "年払い",
    includedLabel: "対応",
    notIncludedLabel: "対象外",
    unlimitedLabel: "無制限",
    minSeatsPattern: new RegExp(`最小${PLANS.team.minSeats}シート`),
  },
];

const STALE_PATTERNS = [
  /Up to 2\b/i,
  /Tối đa 2\b/i,
  /最大2件/,
  /Up to 12\b/i,
  /Tối đa 12\b/i,
  /最大12体/,
  /\b30-day\b/i,
  /\b30 days\b/i,
  /30 ngày/i,
  /30日/,
  /\b7 days\b/i,
  /7 ngày/i,
  /7日/,
  /Unlimited rooms/i,
  /Không giới hạn phòng/i,
  /ルーム・タスク無制限/,
  /unlimited agents/i,
  /không giới hạn agent/i,
  /エージェント無制限/,
  /\b30,000\b/,
];

let activeHost: ReturnType<typeof mountHost> | null = null;

function setupDomForLocale(locale: Locale, path = "/pricing") {
  const host = mountHost();
  activeHost = host;
  const storage = new Map<string, string>();
  Object.assign(window, {
    location: {
      search: `?lang=${locale}`,
      href: `https://kumiro.dev${path}?lang=${locale}`,
      pathname: path,
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
  });
  Object.assign(document, {
    title: "",
    querySelector: () => null,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ billing_enabled: true, pricing_public: true, plans: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
  return host;
}

function byTestId(root: Host, testId: string): Host {
  const found = root.all().find((node) => node.attributes["data-testid"] === testId);
  if (!found) {
    throw new Error(`Missing data-testid="${testId}"`);
  }
  return found;
}

function tableCell(root: Host, rowKey: string, tier: PlanTier): Host {
  const row = byTestId(root, `pricing-row-${rowKey}`);
  const cell = row.all().find((node) => node.attributes["data-plan"] === tier);
  if (!cell) {
    throw new Error(`Missing data-plan="${tier}" in pricing-row-${rowKey}`);
  }
  return cell;
}

function cellIncludedFlag(cell: Host): string | undefined {
  return cell.all().find((node) => "data-included" in node.attributes)?.attributes["data-included"];
}

async function clickButtonStartingWith(root: Host, prefix: string) {
  const button = root
    .all()
    .find((node) => node.tagName === "button" && node.text().startsWith(prefix));
  if (!button) {
    throw new Error(`Missing button starting with "${prefix}"`);
  }
  const click = new Event("click", { bubbles: true });
  Object.defineProperty(click, "target", { value: button });
  await act(async () => {
    root.dispatchEvent(click);
  });
}

afterEach(async () => {
  if (activeHost) {
    await act(async () => {
      activeHost?.root.unmount();
    });
    activeHost = null;
  }
  vi.unstubAllGlobals();
});

describe("v12 M1 pricing parity across PLANS, constants, PricingPage, HomeBelowFold, and EN/VI/JA", () => {
  it("derives PRICING_NUMBERS directly from canonical PLANS", () => {
    expect(PRICING_NUMBERS).toEqual({
      proMonthlyUsd: PLANS.pro.monthlyPriceUsd,
      proYearlyUsd: PLANS.pro.yearlyPriceUsd,
      teamMonthlyUsd: PLANS.team.monthlyPriceUsd,
      teamYearlyUsd: PLANS.team.yearlyPriceUsd,
      trialDays: PLANS.pro.trialDays,
      refundDays: PLANS.pro.refundDays,
    });
  });

  it.each(LOCALES)(
    "renders PricingPage in $locale with exact canonical prices, limits, and feature gates (yearly & monthly)",
    async ({
      locale,
      monthlyLabel,
      yearlyLabel,
      includedLabel,
      notIncludedLabel,
      unlimitedLabel,
      minSeatsPattern,
    }) => {
      const host = setupDomForLocale(locale, "/pricing");
      await act(async () => {
        host.root.render(
          <MemoryRouter initialEntries={["/pricing"]}>
            <I18nProvider>
              <PricingPage />
            </I18nProvider>
          </MemoryRouter>,
        );
      });

      const view = host.container;
      const fullText = view.text();

      // Zero stale numbers anywhere on PricingPage.
      for (const pattern of STALE_PATTERNS) {
        expect(fullText, `locale=${locale} matched stale ${pattern}`).not.toMatch(pattern);
      }

      const freeCard = () => byTestId(view, "pricing-card-free").text();
      const proCard = () => byTestId(view, "pricing-card-pro").text();
      const teamCard = () => byTestId(view, "pricing-card-team").text();

      // Default view is yearly.
      expect(freeCard()).toContain(formatUsd(PLANS.free.yearlyPriceUsd));
      expect(proCard()).toContain(formatUsd(PLANS.pro.yearlyPriceUsd));
      expect(teamCard()).toContain(formatUsd(PLANS.team.yearlyPriceUsd));

      // Switch to monthly.
      await clickButtonStartingWith(view, monthlyLabel);
      expect(freeCard()).toContain(formatUsd(PLANS.free.monthlyPriceUsd));
      expect(proCard()).toContain(formatUsd(PLANS.pro.monthlyPriceUsd));
      expect(teamCard()).toContain(formatUsd(PLANS.team.monthlyPriceUsd));
      expect(proCard()).not.toContain(formatUsd(PLANS.pro.yearlyPriceUsd));
      expect(teamCard()).not.toContain(formatUsd(PLANS.team.yearlyPriceUsd));

      // Switch back to yearly.
      await clickButtonStartingWith(view, yearlyLabel);
      expect(proCard()).toContain(formatUsd(PLANS.pro.yearlyPriceUsd));
      expect(teamCard()).toContain(formatUsd(PLANS.team.yearlyPriceUsd));

      // Team card surfaces min_seats: 2 and max_seats: 200.
      expect(teamCard()).toMatch(minSeatsPattern);
      expect(teamCard()).toContain(String(PLANS.team.maxSeats));

      // Card bullets do not claim Approve & Merge on Free or audit log on Free/Pro.
      expect(freeCard()).not.toMatch(/Approve\s*&\s*Merge|squash[\s-]*merge|SHA/i);
      expect(freeCard()).not.toMatch(/audit|監査/i);
      expect(proCard()).not.toMatch(/audit|監査/i);
      expect(proCard()).toMatch(/Approve\s*&\s*Merge/i);
      expect(teamCard()).toMatch(/audit|監査/i);

      // Card feature limits match PLANS.
      expect(freeCard()).toContain(String(PLANS.free.maxActiveRooms));
      expect(freeCard()).toContain(String(PLANS.free.maxActiveAgents));
      expect(freeCard()).toContain(String(PLANS.free.historyDays));
      expect(freeCard()).toContain(formatStorageBytes(PLANS.free.maxStorageBytes));
      expect(proCard()).toContain(String(PLANS.pro.maxActiveRooms));
      expect(proCard()).toContain(String(PLANS.pro.maxActiveAgents));
      expect(proCard()).toContain(String(PLANS.pro.historyDays));
      expect(proCard()).toContain(formatStorageBytes(PLANS.pro.maxStorageBytes));
      expect(teamCard()).toContain(String(PLANS.team.maxActiveRooms));
      expect(teamCard()).toContain(String(PLANS.team.maxActiveAgents));
      expect(teamCard()).toContain(String(PLANS.team.historyDays));
      expect(teamCard()).toContain(formatStorageBytes(PLANS.team.maxStorageBytes));

      // Comparison table matches every single canonical field from PLANS.
      expect(tableCell(view, "seats", "free").text()).toContain(String(PLANS.free.minSeats));
      expect(tableCell(view, "seats", "pro").text()).toContain(String(PLANS.pro.minSeats));
      expect(tableCell(view, "seats", "team").text()).toMatch(minSeatsPattern);
      expect(tableCell(view, "seats", "team").text()).toContain(String(PLANS.team.maxSeats));

      expect(tableCell(view, "workspaces", "free").text()).toBe(
        String(PLANS.free.maxWorkspacesPerUser),
      );
      expect(tableCell(view, "workspaces", "pro").text()).toBe(
        String(PLANS.pro.maxWorkspacesPerUser),
      );
      expect(tableCell(view, "workspaces", "team").text()).toBe(
        String(PLANS.team.maxWorkspacesPerUser),
      );

      expect(tableCell(view, "rooms", "free").text()).toBe(String(PLANS.free.maxActiveRooms));
      expect(tableCell(view, "rooms", "pro").text()).toBe(String(PLANS.pro.maxActiveRooms));
      expect(tableCell(view, "rooms", "team").text()).toContain(String(PLANS.team.maxActiveRooms));

      expect(tableCell(view, "agents", "free").text()).toBe(String(PLANS.free.maxActiveAgents));
      expect(tableCell(view, "agents", "pro").text()).toBe(String(PLANS.pro.maxActiveAgents));
      expect(tableCell(view, "agents", "team").text()).toContain(
        String(PLANS.team.maxActiveAgents),
      );

      expect(tableCell(view, "repos", "free").text()).toBe(String(PLANS.free.maxRepos));
      expect(tableCell(view, "repos", "pro").text()).toBe(String(PLANS.pro.maxRepos));
      expect(PLANS.team.maxRepos).toBeNull();
      expect(tableCell(view, "repos", "team").text()).toBe(unlimitedLabel);

      expect(tableCell(view, "history", "free").text()).toContain(String(PLANS.free.historyDays));
      expect(tableCell(view, "history", "pro").text()).toContain(String(PLANS.pro.historyDays));
      expect(tableCell(view, "history", "team").text()).toContain(String(PLANS.team.historyDays));

      expect(tableCell(view, "tool_calls", "free").text()).toContain(
        PLANS.free.maxToolCallsPerMonth.toLocaleString("en-US"),
      );
      expect(tableCell(view, "tool_calls", "pro").text()).toContain(
        PLANS.pro.maxToolCallsPerMonth.toLocaleString("en-US"),
      );
      expect(tableCell(view, "tool_calls", "team").text()).toContain(
        PLANS.team.maxToolCallsPerMonth.toLocaleString("en-US"),
      );

      expect(tableCell(view, "storage", "free").text()).toBe(
        formatStorageBytes(PLANS.free.maxStorageBytes),
      );
      expect(tableCell(view, "storage", "pro").text()).toBe(
        formatStorageBytes(PLANS.pro.maxStorageBytes),
      );
      expect(tableCell(view, "storage", "team").text()).toContain(
        formatStorageBytes(PLANS.team.maxStorageBytes),
      );

      expect(tableCell(view, "byok_runs", "free").text()).toContain(
        PLANS.free.maxByokRunsPerMonth.toLocaleString("en-US"),
      );
      expect(tableCell(view, "byok_runs", "pro").text()).toContain(
        PLANS.pro.maxByokRunsPerMonth.toLocaleString("en-US"),
      );
      expect(tableCell(view, "byok_runs", "team").text()).toContain(
        PLANS.team.maxByokRunsPerMonth.toLocaleString("en-US"),
      );

      expect(tableCell(view, "starter_turns", "free").text()).toContain(
        String(PLANS.free.maxStarterAgentTurnsPerMonth),
      );
      expect(tableCell(view, "starter_turns", "pro").text()).toContain(
        String(PLANS.pro.maxStarterAgentTurnsPerMonth),
      );
      expect(tableCell(view, "starter_turns", "team").text()).toContain(
        String(PLANS.team.maxStarterAgentTurnsPerMonth),
      );

      expect(tableCell(view, "email_to_room", "free").text()).toBe(
        String(PLANS.free.features.emailToRoomAddresses),
      );
      expect(tableCell(view, "email_to_room", "pro").text()).toBe(
        String(PLANS.pro.features.emailToRoomAddresses),
      );
      expect(tableCell(view, "email_to_room", "team").text()).toContain(
        String(PLANS.team.features.emailToRoomAddresses),
      );

      expect(tableCell(view, "packs", "free").text()).toBe(String(PLANS.free.features.packs));
      expect(tableCell(view, "packs", "pro").text()).toBe(String(PLANS.pro.features.packs));
      expect(PLANS.team.features.packs).toBeNull();
      expect(tableCell(view, "packs", "team").text()).toBe(unlimitedLabel);

      expect(tableCell(view, "integrations", "free").text()).toBe(
        String(PLANS.free.features.integrations),
      );
      expect(tableCell(view, "integrations", "pro").text()).toBe(
        String(PLANS.pro.features.integrations),
      );
      expect(PLANS.team.features.integrations).toBeNull();
      expect(tableCell(view, "integrations", "team").text()).toBe(unlimitedLabel);

      // Room memory: true on all 3.
      for (const tier of ["free", "pro", "team"] as const) {
        const cell = tableCell(view, "room_memory", tier);
        expect(cellIncludedFlag(cell)).toBe(String(PLANS[tier].features.roomMemory));
      }

      // Approve & Merge: NOT included on Free; included on Pro & Team.
      const freeMerge = tableCell(view, "approve_merge", "free");
      const proMerge = tableCell(view, "approve_merge", "pro");
      const teamMerge = tableCell(view, "approve_merge", "team");
      expect(cellIncludedFlag(freeMerge)).toBe("false");
      expect(freeMerge.text()).toBe(notIncludedLabel);
      expect(cellIncludedFlag(proMerge)).toBe("true");
      expect(proMerge.text()).toBe(includedLabel);
      expect(cellIncludedFlag(teamMerge)).toBe("true");
      expect(teamMerge.text()).toBe(includedLabel);

      // Audit log: NOT included on Free or Pro; included (365 days) on Team only.
      const freeAudit = tableCell(view, "audit_log", "free");
      const proAudit = tableCell(view, "audit_log", "pro");
      const teamAudit = tableCell(view, "audit_log", "team");
      expect(cellIncludedFlag(freeAudit)).toBe("false");
      expect(freeAudit.text()).toBe(notIncludedLabel);
      expect(cellIncludedFlag(proAudit)).toBe("false");
      expect(proAudit.text()).toBe(notIncludedLabel);
      expect(proAudit.text()).not.toMatch(/30/);
      expect(cellIncludedFlag(teamAudit)).toBe("true");
      expect(teamAudit.text()).toContain(includedLabel);
      expect(teamAudit.text()).toContain(String(PLANS.team.historyDays));
    },
  );

  it.each(LOCALES)(
    "renders HomeBelowFold pricing preview in $locale matching PLANS (yearly & monthly)",
    async ({ locale, monthlyLabel, minSeatsPattern }) => {
      const host = setupDomForLocale(locale, "/");
      await act(async () => {
        host.root.render(
          <MemoryRouter initialEntries={["/"]}>
            <I18nProvider>
              <HomeBelowFold />
            </I18nProvider>
          </MemoryRouter>,
        );
      });

      const view = host.container;
      const pricingText = view.text();
      for (const pattern of STALE_PATTERNS) {
        expect(pricingText, `home locale=${locale} matched stale ${pattern}`).not.toMatch(pattern);
      }

      const freeCard = () => byTestId(view, "home-pricing-card-free").text();
      const proCard = () => byTestId(view, "home-pricing-card-pro").text();
      const teamCard = () => byTestId(view, "home-pricing-card-team").text();

      expect(freeCard()).toContain(formatUsd(PLANS.free.yearlyPriceUsd));
      expect(proCard()).toContain(formatUsd(PLANS.pro.yearlyPriceUsd));
      expect(teamCard()).toContain(formatUsd(PLANS.team.yearlyPriceUsd));
      expect(teamCard()).toMatch(minSeatsPattern);
      expect(freeCard()).not.toMatch(/Approve\s*&\s*Merge|audit|監査/i);
      expect(proCard()).not.toMatch(/audit|監査/i);

      await clickButtonStartingWith(view, monthlyLabel);
      expect(proCard()).toContain(formatUsd(PLANS.pro.monthlyPriceUsd));
      expect(teamCard()).toContain(formatUsd(PLANS.team.monthlyPriceUsd));
    },
  );
});
