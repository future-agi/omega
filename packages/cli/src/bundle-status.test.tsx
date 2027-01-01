import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OmegaBillingBundleStatus } from "@omega/managed-client";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import {
  filterModelsByTierBadge,
  formatBundlePlanTierLabel,
  formatBundleStatusChip,
  formatBundleStatusLines,
  formatModelTierBadge,
  formatResetCountdown,
  parseModelTierFilter,
} from "./bundle-status.js";
import { GatewayCreditsCard } from "./chat/tui/components/GatewayCreditsCard.js";
import { GatewayModelPicker } from "./chat/tui/components/GatewayModelPicker.js";
import { defaultTuiTheme } from "./chat/tui/theme.js";
import { gatewayCreditsCommand, gatewayWhoamiCommand } from "./gateway-cli-commands.js";
import { fetchGatewayCredits, fetchGatewayModels } from "./gateway-client.js";
import { modelCatalogList } from "./model-catalog-list.js";

const tempDirs: string[] = [];

afterEach(() => {
  cleanup();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function plain(frame: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  return (frame ?? "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "");
}

const PROMO_BUNDLE: OmegaBillingBundleStatus = {
  schemaVersion: "omega-bundle-status/v1",
  planTier: "pro_tier",
  tierName: "Hosted Pro Plan",
  promoActive: true,
  promoLabel: "Seasonal Promo",
  promoExpiresAt: "2027-04-01T00:00:00.000Z",
  noAutoChargeNotice: "no auto-charge (opt-in required after promo)",
  usagePct: 42,
  window5hPct: 20,
  window5hUsedUsd: 8,
  window5hLimitUsd: 40,
  window5hResetsAt: "2027-03-05T18:00:00.000Z",
  windowWeeklyPct: 30,
  windowWeeklyUsedUsd: 27,
  windowWeeklyLimitUsd: 90,
  windowWeeklyResetsAt: "2027-03-10T00:00:00.000Z",
  windowResetsAt: "2027-03-05T18:00:00.000Z",
  dailyRequestsUsed: 24,
  dailyRequestsLimit: 80,
  fallbackActive: false,
  modelTierBadges: ["included", "fallback"],
  modelBadgesById: {
    "acme/open-model": "included",
    "acme/frontier-model": "frontier",
    "acme/fast-model": "fallback",
  },
  modelBadgeLabelsById: {
    "acme/open-model": "Included · ZDR",
    "acme/frontier-model": "Frontier",
    "acme/fast-model": "Fallback",
  },
  badgeLabels: {
    included: "Included · ZDR",
    frontier: "Frontier",
    fallback: "Fallback",
  },
  usageBySurface: {
    omega_tui: { spentUsd: 6.5, requests: 18 },
    omega_console: { spentUsd: 1.5, requests: 4 },
    omega_eval: { spentUsd: 1, requests: 2 },
  },
  zdrVerified: true,
  autoChargeAfterPromo: false,
  promoWave: "wave_1",
};

describe("bundle-status formatting & filtering helpers", () => {
  it("renders server-provided tierName, promoLabel, badgeLabel, and generic fallbacks without hardcoded plans", () => {
    expect(
      formatModelTierBadge("included", { badgeLabel: "Included Tier", zdrVerified: true }),
    ).toBe("Included Tier");
    expect(formatModelTierBadge("included", { zdrVerified: true })).toBe("Included · ZDR");
    expect(formatModelTierBadge("included", { zdrVerified: false })).toBe("Included");
    expect(formatModelTierBadge("fallback")).toBe("Fallback");
    expect(formatModelTierBadge("")).toBe("Bundle");

    // Server-provided plan & promo labels.
    expect(
      formatBundlePlanTierLabel({
        planTier: "starter",
        tierName: "Starter Plan",
        promoActive: false,
      }),
    ).toBe("Starter Plan");
    expect(
      formatBundlePlanTierLabel({
        planTier: "pro",
        tierName: "Pro Plan",
        promoActive: true,
        promoLabel: "Launch Offer",
      }),
    ).toBe("Pro Plan · Launch Offer");

    // Generic fallbacks when server omits display labels.
    expect(formatBundlePlanTierLabel({ planTier: "custom_id", promoActive: false })).toBe("Plan");
    expect(formatBundlePlanTierLabel({ planTier: "custom_id", promoActive: true })).toBe(
      "Plan · Promo",
    );

    expect(parseModelTierFilter("included")).toBe("included");
    expect(parseModelTierFilter("tier-a")).toBe("tier-a");
    expect(parseModelTierFilter("FALLBACK")).toBe("fallback");
    expect(parseModelTierFilter("invalid badge!")).toBeUndefined();
    expect(parseModelTierFilter("")).toBeUndefined();

    const now = new Date("2027-03-05T15:45:00.000Z");
    expect(formatResetCountdown("2027-03-05T18:00:00.000Z", now)).toBe("in 2h 15m");

    const lines = formatBundleStatusLines(PROMO_BUNDLE, { now }).join("\n");
    expect(lines).toContain("Hosted Pro Plan · Seasonal Promo · ZDR verified");
    expect(lines).toContain(
      "Seasonal Promo (ends 2027-04-01 00:00 UTC · wave_1 · no auto-charge (opt-in required after promo))",
    );
    expect(lines).toContain(
      "42% cycle · 5h $8.00/$40.00 (20%, resets in 2h 15m) · wk $27.00/$90.00 (30%, resets in 4d 8h)",
    );
    expect(lines).toContain("Daily     24 / 80 requests");
    expect(lines).toContain(
      "Surfaces  TUI $6.50 · 18 req · Console $1.50 · 4 req · Evals $1.00 · 2 req",
    );
    expect(lines).toContain("Included · ZDR · Fallback");

    const chip = formatBundleStatusChip(PROMO_BUNDLE, { now });
    expect(chip).toBe(
      "Hosted Pro Plan · Seasonal Promo · ends 2027-04-01 · 42% used · 5h 20% · wk 30% · resets in 2h 15m · ZDR",
    );

    // Fallback + no 5h cap + degraded telemetry + omitted labels.
    const minimalFallback: OmegaBillingBundleStatus = {
      planTier: "tier_z",
      promoActive: false,
      usagePct: 60,
      window5hPct: null,
      windowWeeklyPct: 50,
      fallbackActive: true,
      usageDegraded: true,
      modelTierBadges: ["standard", "fallback"],
      zdrVerified: false,
    };
    const fallbackLines = formatBundleStatusLines(minimalFallback, { now }).join("\n");
    expect(fallbackLines).toContain("Bundle    Plan");
    expect(fallbackLines).toContain("no 5h limit");
    expect(fallbackLines).toContain("Live usage temporarily unavailable");
    expect(fallbackLines).toContain("Fallback active (non-blocking slow lane");
    expect(fallbackLines).toContain("Standard · Fallback");
    expect(formatBundleStatusChip(minimalFallback, { now })).toContain("Plan");
    expect(formatBundleStatusChip(minimalFallback, { now })).toContain("no 5h limit");
    expect(formatBundleStatusChip(minimalFallback, { now })).toContain("Fallback");

    // Request-capped 5h tier (window5hPct numeric, window5hLimitUsd = 0) renders % instead of "no 5h limit",
    // and zero-activity surfaces are omitted from the compact CLI breakdown.
    const requestCapped: OmegaBillingBundleStatus = {
      planTier: "request_tier",
      tierName: "Starter Tier",
      promoActive: false,
      usagePct: 40,
      window5hPct: 40,
      window5hUsedUsd: 0,
      window5hLimitUsd: 0,
      dailyRequestsUsed: 6,
      dailyRequestsLimit: 80,
      usageBySurface: {
        omega_tui: { spentUsd: 0, requests: 6 },
        api: { spentUsd: 0, requests: 0 },
      },
      fallbackActive: false,
      modelTierBadges: [],
      zdrVerified: true,
    };
    const reqLines = formatBundleStatusLines(requestCapped, { now }).join("\n");
    expect(reqLines).toContain("40% (5h)");
    expect(reqLines).not.toContain("no 5h limit");
    expect(reqLines).toContain("Surfaces  TUI $0.00 · 6 req");
    expect(reqLines).not.toContain("API");

    // Uncapped 5h tier (window5hPct: null) with both window5hResetsAt and windowWeeklyResetsAt present:
    // chip and lines MUST show the weekly reset countdown, never the unused 5h reset countdown.
    const uncapped5hWithBothResets: OmegaBillingBundleStatus = {
      planTier: "pro_tier",
      tierName: "Pro Plan",
      promoActive: false,
      usagePct: 40,
      window5hPct: null,
      window5hResetsAt: "2027-03-05T20:45:00.000Z", // +5h
      windowWeeklyPct: 40,
      windowWeeklyResetsAt: "2027-03-10T00:00:00.000Z", // +4d 8h
      windowResetsAt: "2027-03-10T00:00:00.000Z",
      fallbackActive: false,
      modelTierBadges: [],
      zdrVerified: true,
    };
    expect(formatBundleStatusChip(uncapped5hWithBothResets, { now })).toBe(
      "Pro Plan · 40% used · no 5h limit · wk 40% · resets in 4d 8h · ZDR",
    );
    const { windowResetsAt: _omittedReset, ...uncappedWithoutWindowResetsAt } =
      uncapped5hWithBothResets;
    expect(formatBundleStatusChip(uncappedWithoutWindowResetsAt, { now })).toBe(
      "Pro Plan · 40% used · no 5h limit · wk 40% · resets in 4d 8h · ZDR",
    );
    const uncappedLines = formatBundleStatusLines(uncapped5hWithBothResets, { now }).join("\n");
    expect(uncappedLines).toContain("no 5h limit · 40% (weekly, resets in 4d 8h)");
    expect(uncappedLines).not.toContain("resets in 5h");

    // Separator-insensitive tier badge filtering (`tier-a` matches `tier_a`).
    const filtered = filterModelsByTierBadge(
      [
        { id: "a", badge: "tier_a" },
        { id: "b", badge: "frontier" },
        { id: "c", badge: "fallback" },
      ],
      "tier-a",
      (item) => item.badge,
    );
    expect(filtered.map((item) => item.id)).toEqual(["a"]);
  });
});

describe("TUI GatewayModelPicker & GatewayCreditsCard bundle UX", () => {
  it("displays server-provided tier badge labels, filters by tierFilter, and shows non-blocking bundle status", async () => {
    const models = await fetchGatewayModels({
      gatewayUrl: "http://127.0.0.1:9",
      env: {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "acme/open-model",
                provider: "acme",
                bundleTierBadge: "included",
                bundleTierBadgeLabel: "Included · ZDR",
                zdrVerified: true,
                pricing: { inputPerM: 0, outputPerM: 0 },
              },
              {
                id: "acme/frontier-model",
                provider: "acme",
                tierBadge: "frontier",
                tierBadgeLabel: "Frontier",
                pricing: { inputPerM: 5, outputPerM: 25 },
              },
              {
                id: "acme/fast-model",
                provider: "acme",
                tier_badge: "fallback",
                badge_label: "Fallback",
                zdr_verified: true,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    expect(models[0]?.tierBadge).toBe("included");
    expect(models[0]?.tierBadgeLabel).toBe("Included · ZDR");
    expect(models[0]?.zdrVerified).toBe(true);
    expect(models[1]?.tierBadge).toBe("frontier");
    expect(models[2]?.tierBadge).toBe("fallback");

    const allFrame = plain(
      render(
        <GatewayModelPicker
          theme={defaultTuiTheme}
          models={models}
          bundleStatus={PROMO_BUNDLE}
          columns={120}
          onSelect={() => {}}
        />,
      ).lastFrame(),
    );
    expect(allFrame).toContain("Included · ZDR");
    expect(allFrame).toContain("Frontier");
    expect(allFrame).toContain("Fallback");
    expect(allFrame).toContain("Hosted Pro Plan · Seasonal Promo");

    const filteredFrame = plain(
      render(
        <GatewayModelPicker
          theme={defaultTuiTheme}
          models={models}
          tierFilter="included"
          bundleStatus={PROMO_BUNDLE}
          columns={120}
          onSelect={() => {}}
        />,
      ).lastFrame(),
    );
    expect(filteredFrame).toContain("open-model");
    expect(filteredFrame).not.toContain("frontier-model");
    expect(filteredFrame).not.toContain("fast-model");
  });

  it("renders server-provided promo, rolling 5h/weekly USD windows, per-surface breakdown, ZDR, and fallback inside GatewayCreditsCard", async () => {
    const credits = await fetchGatewayCredits({
      gatewayUrl: "http://127.0.0.1:9",
      env: {},
      accessToken: "k",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            orgId: "org_1",
            plan: "pro_tier",
            currency: "USD",
            balanceUsd: 10,
            monthlySpendUsd: 0,
            topUpUrl: "https://example.com/topup",
            transactions: [],
            bundle_status: {
              plan_tier: "pro_tier",
              tier_name: "Hosted Pro Plan",
              promo_active: true,
              promo_label: "Seasonal Promo",
              promo_expires_at: "2027-04-01T00:00:00.000Z",
              no_auto_charge_notice: "no auto-charge",
              usage_pct: 55,
              window_5h_pct: 30,
              window_5h_used_micros: 12_000_000,
              window_5h_limit_micros: 40_000_000,
              window_weekly_pct: 50,
              window_weekly_used_micros: 45_000_000,
              window_weekly_limit_micros: 90_000_000,
              daily_requests_used: 12,
              daily_requests_limit: 80,
              by_surface: {
                omega_tui: { spent_micros: 10_000_000, requests: 9 },
                omega_eval: { spent_micros: 2_500_000, requests: 3 },
              },
              fallback_active: true,
              model_tier_badges: [
                { badge: "included", badge_label: "Included · ZDR" },
                { badge: "fallback", badge_label: "Fallback" },
              ],
              zdr_verified: true,
              auto_charge_after_promo: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const frame = plain(
      render(
        <GatewayCreditsCard
          theme={defaultTuiTheme}
          accountLabel="dev@example.com"
          orgName="Builders"
          credits={credits}
          columns={120}
        />,
      ).lastFrame(),
    );
    expect(frame).toContain("Hosted Pro Plan · Seasonal Promo · ZDR");
    expect(frame).toContain("Seasonal Promo · ends 2027-04-01 00:00 UTC · no auto-charge");
    expect(frame).toContain("55% cycle · 5h $12.00/$40.00 (30%) · wk $45.00/$90.00 (50%)");
    expect(frame).toContain("12 / 80 requests");
    expect(frame).toContain("TUI $10.00 · 9 req · Evals $2.50 · 3 req");
    expect(frame).toContain("Fallback active (non-blocking slow lane)");
    expect(frame).toContain("Included · ZDR · Fallback");
    expect(frame).not.toMatch(/undefined|NaN|null|\[object/u);
  });
});

describe("CLI gateway credits/whoami & `omega models --tier` integration", () => {
  it("prints server-provided bundle status in `omega credits` and `omega whoami` (text and --json)", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-bundle-cli-"));
    tempDirs.push(home);
    const body = {
      authenticated: true,
      kind: "account",
      user: { id: "u1", email: "dev@example.test", name: "Dev" },
      org: { id: "o1", name: "Builders", plan: "pro_tier" },
      orgId: "o1",
      plan: "pro_tier",
      currency: "USD",
      balanceUsd: 15,
      monthlySpendUsd: 2,
      topUpUrl: "https://example.com/topup",
      transactions: [],
      bundleStatus: PROMO_BUNDLE,
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/key")) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    let creditsOut = "";
    const creditsCode = await gatewayCreditsCommand([], {
      stdout: { write: (c: string) => ((creditsOut += c), true) },
      env: {
        OMEGA_HOME: home,
        HOME: home,
        AGENTCC_API_KEY: "k",
        OMEGA_GATEWAY_URL: "http://127.0.0.1:9",
      },
      fetchImpl,
    });
    expect(creditsCode).toBe(0);
    expect(creditsOut).toContain("Hosted Pro Plan · Seasonal Promo · ZDR verified");
    expect(creditsOut).toContain("42% cycle · 5h $8.00/$40.00 (20%");

    let whoamiJson = "";
    const whoamiCode = await gatewayWhoamiCommand(["--json"], {
      stdout: { write: (c: string) => ((whoamiJson += c), true) },
      env: {
        OMEGA_HOME: home,
        HOME: home,
        AGENTCC_API_KEY: "k",
        OMEGA_GATEWAY_URL: "http://127.0.0.1:9",
      },
      fetchImpl,
    });
    expect(whoamiCode).toBe(0);
    expect(JSON.parse(whoamiJson).bundleStatus.planTier).toBe("pro_tier");
  });

  it("filters `omega models --tier free|standard` generically and exits 2 on invalid tier syntax", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-models-tier-"));
    tempDirs.push(home);
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1,
        api: {
          openrouter: {
            id: "openrouter",
            models: {
              "acme/open-model": { id: "acme/open-model" },
              "acme/frontier-model": { id: "acme/frontier-model" },
              "acme/community-model:free": { id: "acme/community-model:free" },
            },
          },
        },
      }),
    );
    const run = async (args: readonly string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await modelCatalogList(args, {
        stdout: { write: (c) => void out.push(c) },
        stderr: { write: (c) => void err.push(c) },
        env: { OMEGA_HOME: home },
      });
      return { code, stdout: out.join(""), stderr: err.join("") };
    };

    const standard = await run(["--provider", "openrouter", "--tier", "standard"]);
    expect(standard.code).toBe(0);
    expect(standard.stdout).toContain("acme/open-model");
    expect(standard.stdout).toContain("[Standard]");
    expect(standard.stdout).not.toContain("acme/community-model:free");

    const standardJson = await run(["--provider", "openrouter", "--tier", "standard", "--json"]);
    expect(standardJson.code).toBe(0);
    const parsedStandard = JSON.parse(standardJson.stdout) as {
      tier: string;
      providers: Array<{ modelIds: string[] }>;
    };
    expect(parsedStandard.tier).toBe("standard");
    expect(parsedStandard.providers[0]?.modelIds).toContain("acme/frontier-model");
    expect(parsedStandard.providers[0]?.modelIds).not.toContain("acme/community-model:free");

    const free = await run(["--provider", "openrouter", "--tier", "free"]);
    expect(free.code).toBe(0);
    expect(free.stdout).toContain("acme/community-model:free");
    expect(free.stdout).toContain("[Free]");
    expect(free.stdout).not.toContain("acme/open-model");

    const invalid = await run(["--tier", "bad tier!"]);
    expect(invalid.code).toBe(2);
    expect(invalid.stdout).toContain("--tier needs a valid tier identifier");
  });

  it("renders a generic Coming soon badge in CLI lines, status chip, and GatewayCreditsCard", () => {
    const comingSoonStatus = {
      planTier: "preview_plan",
      tierName: "Model Bundles",
      comingSoon: true,
      comingSoonLabel: "Coming soon",
      promoActive: false,
      usagePct: 0,
      fallbackActive: false,
      modelTierBadges: [],
      zdrVerified: false,
    };
    const lines = formatBundleStatusLines(comingSoonStatus);
    expect(lines[0]).toBe("Bundle    Model Bundles · Coming soon");
    expect(lines.some((line) => line.startsWith("Windows"))).toBe(false);

    const chip = formatBundleStatusChip(comingSoonStatus);
    expect(chip).toBe("Model Bundles · Coming soon");

    const rendered = render(
      <GatewayCreditsCard
        theme={defaultTuiTheme}
        accountLabel="dev@example.test"
        orgName="Builders"
        columns={120}
        credits={{
          orgId: "o1",
          plan: "free",
          currency: "USD",
          balanceUsd: 10,
          topUpUrl: "https://example.com/topup",
          transactions: [],
          bundleStatus: comingSoonStatus,
        }}
      />,
    );
    const frame = plain(rendered.lastFrame());
    expect(frame).toContain("Model Bundles · Coming soon");
    expect(frame).not.toContain("Windows");
    expect(frame).not.toMatch(/undefined|NaN|null|\[object/u);
  });
});
