import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { OmegaClient, OMEGA_CLIENT_SURFACE, resolveOmegaClientRoute, type OmegaApiPromise } from "./client.js";
import {
  parseOmegaBillingBundleStatus,
  parseOmegaBundlePlanTier,
  parseOmegaModelTierBadge,
  type OmegaBillingAccountsPage,
  type OmegaBillingAggregatedUsage,
  type OmegaBillingBundleStatus,
  type OmegaBillingCheckout,
  type OmegaBillingEntitlementDecision,
  type OmegaBillingIntegrity,
  type OmegaBillingPlanCatalog,
  type OmegaBillingToolChargeResult
} from "./billing.js";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(body: unknown = { ok: true }): { readonly fn: typeof fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("OmegaBillingResource", () => {
  it("locks every authenticated billing route into the client surface", () => {
    expect(Object.keys(OMEGA_CLIENT_SURFACE.billing)).toEqual([
      "listPlans",
      "listCreditPacks",
      "listAccounts",
      "createAccount",
      "startCheckout",
      "chargeTool",
      "recordUsage",
      "getUsage",
      "checkEntitlement",
      "enforceEntitlement",
      "getSubscription",
      "getBundleStatus",
      "getInvoice",
      "verifyIntegrity",
      "getCredits",
      "startCreditCheckout"
    ]);
    expect(resolveOmegaClientRoute("billing", "startCreditCheckout")).toEqual({
      method: "POST",
      path: "/billing/accounts/:id/credits/checkout"
    });
    expect(resolveOmegaClientRoute("billing", "providerWebhook")).toBeUndefined();
  });

  it("provides typed defaults for catalog, account, usage, entitlement, checkout, and integrity reads", () => {
    const omega = new OmegaClient({ fetch: stubFetch().fn });
    const period = { start: "2026-07-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" };
    expectTypeOf(omega.billing.listPlans()).toEqualTypeOf<OmegaApiPromise<OmegaBillingPlanCatalog>>();
    expectTypeOf(omega.billing.listAccounts()).toEqualTypeOf<OmegaApiPromise<OmegaBillingAccountsPage>>();
    expectTypeOf(omega.billing.getUsage("acct", period)).toEqualTypeOf<OmegaApiPromise<OmegaBillingAggregatedUsage>>();
    expectTypeOf(
      omega.billing.checkEntitlement("acct", period, { dimension: "sandboxMinutes", amount: 1 })
    ).toEqualTypeOf<OmegaApiPromise<OmegaBillingEntitlementDecision>>();
    expectTypeOf(omega.billing.startCheckout("acct", "team")).toEqualTypeOf<OmegaApiPromise<OmegaBillingCheckout>>();
    expectTypeOf(omega.billing.verifyIntegrity("acct")).toEqualTypeOf<OmegaApiPromise<OmegaBillingIntegrity>>();
  });

  it("encodes account ids and sends period queries and entitlement bodies", async () => {
    const { fn, calls } = stubFetch({ allowed: true });
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch: fn });
    const period = { start: "2026-07-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" };

    await omega.billing.checkEntitlement(
      "org/acme",
      period,
      { dimension: "agentProcesses", amount: 2, directUsage: { agentProcesses: 1 } },
      { idempotencyKey: "ent-1" }
    );

    expect(calls[0]!.url).toBe(
      "https://api.omega.test/billing/accounts/org%2Facme/entitlement?start=2026-07-01T00%3A00%3A00.000Z&end=2026-08-01T00%3A00%3A00.000Z"
    );
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      dimension: "agentProcesses",
      amount: 2,
      directUsage: { agentProcesses: 1 }
    });
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer key");
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("ent-1");
  });

  it("uses the settlement key for tool charges and keeps provider webhooks outside the browser SDK", async () => {
    const { fn, calls } = stubFetch({
      ok: true,
      schemaVersion: "omega-billing-tool-charge/v1",
      kind: "call",
      debitedCents: 25,
      balanceCents: 975,
      usageRecorded: true
    });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const result = await omega.billing.chargeTool("acct 1", {
      cents: 25,
      kind: "call",
      sourceRef: "connector-call:weather:1",
      idempotencyKey: "charge-1",
      connectorId: "weather"
    });

    expectTypeOf(result).toEqualTypeOf<OmegaBillingToolChargeResult>();
    expect(calls[0]!.url).toBe("https://api.omega.test/billing/accounts/acct%201/tool-charge");
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("charge-1");
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ idempotencyKey: "charge-1", cents: 25 });
  });

  it("routes account, invoice, credit, and checkout operations exactly", async () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const period = { start: "2026-01-01T00:00:00.000Z", end: "2026-02-01T00:00:00.000Z" };

    await omega.billing.listAccounts({ limit: 20, offset: 40 });
    await omega.billing.createAccount({ id: "acct", name: "Acme" });
    await omega.billing.getInvoice("acct", period);
    await omega.billing.getCredits("acct", { limit: 10, offset: 2 });
    await omega.billing.startCreditCheckout("acct", "credits_2000");

    expect(calls.map(({ url, init }) => [init.method, url])).toEqual([
      ["GET", "https://api.omega.test/billing/accounts?limit=20&offset=40"],
      ["POST", "https://api.omega.test/billing/accounts"],
      ["GET", "https://api.omega.test/billing/accounts/acct/invoice?start=2026-01-01T00%3A00%3A00.000Z&end=2026-02-01T00%3A00%3A00.000Z"],
      ["GET", "https://api.omega.test/billing/accounts/acct/credits?limit=10&offset=2"],
      ["POST", "https://api.omega.test/billing/accounts/acct/credits/checkout"]
    ]);
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({ packId: "credits_2000" });
  });

  it("exposes typed plan-agnostic bundle status reads and parses camelCase + snake_case contracts safely", async () => {
    const payload = {
      schemaVersion: "omega-bundle-status/v1",
      planTier: "pro",
      tierName: "Pro Plan",
      promoActive: true,
      promoLabel: "Launch Promo",
      promoExpiresAt: "2027-04-01T00:00:00.000Z",
      noAutoChargeNotice: "Opt-in required after promotion ends",
      usagePct: 42.5,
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
      modelTierBadges: {
        "acme/open-model": "included",
        "acme/frontier-model": "frontier",
        "acme/fast-model": "fallback"
      },
      badgeLabels: {
        included: "Included Tier",
        frontier: "Frontier",
        fallback: "Fallback"
      },
      usageBySurface: {
        omega_tui: { spentUsd: 6.5, requests: 18 },
        omega_console: { spentUsd: 1.5, requests: 4 },
        omega_eval: { spentUsd: 1, requests: 2 }
      },
      usageSource: "gateway_live",
      usageDegraded: false,
      zdrVerified: true,
      autoChargeAfterPromo: false,
      promoWave: "wave_1"
    };
    const { fn, calls } = stubFetch(payload);
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const statusPromise = omega.billing.getBundleStatus("acct/1");
    expectTypeOf(statusPromise).toEqualTypeOf<OmegaApiPromise<OmegaBillingBundleStatus>>();
    const raw = await statusPromise;
    expect(calls[0]!.url).toBe("https://api.omega.test/billing/accounts/acct%2F1/bundle-status");

    const parsed = parseOmegaBillingBundleStatus(raw);
    expect(parsed).toEqual({
      schemaVersion: "omega-bundle-status/v1",
      planTier: "pro",
      tierName: "Pro Plan",
      promoActive: true,
      promoLabel: "Launch Promo",
      promoExpiresAt: "2027-04-01T00:00:00.000Z",
      noAutoChargeNotice: "Opt-in required after promotion ends",
      usagePct: 42.5,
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
      modelTierBadges: ["included", "frontier", "fallback"],
      modelBadgesById: {
        "acme/open-model": "included",
        "acme/frontier-model": "frontier",
        "acme/fast-model": "fallback"
      },
      badgeLabels: {
        included: "Included Tier",
        frontier: "Frontier",
        fallback: "Fallback"
      },
      usageBySurface: {
        omega_tui: { spentUsd: 6.5, requests: 18 },
        omega_console: { spentUsd: 1.5, requests: 4 },
        omega_eval: { spentUsd: 1, requests: 2 }
      },
      usageSource: "gateway_live",
      usageDegraded: false,
      zdrVerified: true,
      autoChargeAfterPromo: false,
      promoWave: "wave_1"
    });

    // Parses snake_case gateway usage snapshot with micros -> USD conversion and by_surface metrics.
    const snake = parseOmegaBillingBundleStatus({
      data: {
        plan_tier: "custom_team",
        tier_name: "Team Plan",
        promo_active: false,
        usage_pct: "61",
        window_5h_pct: null,
        window_5h_limit_micros: 0,
        window_weekly_pct: 48,
        window_weekly_used_micros: 36_000_000,
        window_weekly_limit_micros: 75_000_000,
        window_weekly_resets_at: "2027-03-12T00:00:00Z",
        daily_requests_used: 15,
        daily_requests_limit: 500,
        slow_lane_active: true,
        usage_source: "local_state",
        usage_degraded: true,
        by_surface: {
          omega_tui: { spent_micros: 12_500_000, requests: 11 },
          omega_eval: { spent_micros: 2_500_000, requests: 4 }
        },
        model_tier_badges: ["standard", "invalid badge!", "fallback"],
        zdr_verified: true,
        model_pools: [
          {
            model_id: "acme/open-model",
            limit_usd: 120,
            used_usd: 30,
            usage_pct: 25,
            badge: "standard",
            badge_label: "Standard · ZDR",
            zdr_verified: true
          }
        ]
      }
    });
    expect(snake).toEqual({
      planTier: "custom_team",
      tierName: "Team Plan",
      promoActive: false,
      usagePct: 61,
      window5hPct: null,
      window5hLimitUsd: 0,
      windowWeeklyPct: 48,
      windowWeeklyUsedUsd: 36,
      windowWeeklyLimitUsd: 75,
      windowWeeklyResetsAt: "2027-03-12T00:00:00Z",
      windowResetsAt: "2027-03-12T00:00:00Z",
      dailyRequestsUsed: 15,
      dailyRequestsLimit: 500,
      fallbackActive: true,
      usageSource: "local_state",
      usageDegraded: true,
      usageBySurface: {
        omega_tui: { spentUsd: 12.5, requests: 11 },
        omega_eval: { spentUsd: 2.5, requests: 4 }
      },
      modelTierBadges: ["standard", "fallback"],
      badgeLabels: {
        standard: "Standard · ZDR"
      },
      zdrVerified: true,
      modelPools: [
        {
          modelId: "acme/open-model",
          allowanceUsd: 120,
          usedUsd: 30,
          usagePct: 25,
          badge: "standard",
          badgeLabel: "Standard · ZDR",
          zdrVerified: true
        }
      ]
    });

    // Accepts any plan-agnostic server tier string & badge slug, while rejecting empty/control/invalid inputs.
    expect(parseOmegaBundlePlanTier("starter")).toBe("starter");
    expect(parseOmegaBundlePlanTier("enterprise_custom")).toBe("enterprise_custom");
    expect(parseOmegaBundlePlanTier("   ")).toBeUndefined();
    expect(parseOmegaBundlePlanTier("bad\ntier")).toBeUndefined();
    expect(parseOmegaModelTierBadge("included")).toBe("included");
    expect(parseOmegaModelTierBadge("tier-2")).toBe("tier-2");
    expect(parseOmegaModelTierBadge("invalid badge!")).toBeUndefined();
    expect(parseOmegaBillingBundleStatus({ planTier: "", usagePct: 10 })).toBeUndefined();
    expect(parseOmegaBillingBundleStatus({ planTier: "starter", usagePct: 105 })).toBeUndefined();
    expect(parseOmegaBillingBundleStatus({ planTier: "starter", usagePct: -1 })).toBeUndefined();
    expect(
      parseOmegaBillingBundleStatus({ schemaVersion: "omega-bundle-status/v99", planTier: "starter", usagePct: 10 })
    ).toBeUndefined();

    // Ignore prototype-pollution keys in maps.
    const polluted = JSON.parse(
      '{"planTier":"starter","usagePct":10,"modelTierBadges":{"__proto__":"frontier","acme/open-model":"included"},"by_surface":{"__proto__":{"spent_micros":1000},"omega_tui":{"spent_micros":500000,"requests":2}}}'
    ) as unknown;
    const clean = parseOmegaBillingBundleStatus(polluted);
    expect(clean?.modelBadgesById).toEqual({ "acme/open-model": "included" });
    expect(clean?.modelTierBadges).toEqual(["included"]);
    expect(clean?.usageBySurface).toEqual({ omega_tui: { spentUsd: 0.5, requests: 2 } });

    // Accepts structured per-model badge entries (with server-provided labels), nested promo/wave objects, and pools.
    const structured = parseOmegaBillingBundleStatus({
      planTier: "pro",
      tierName: "Hosted Pro",
      promoActive: true,
      promo: {
        label: "Seasonal Pass",
        expiresAt: "2027-04-01T00:00:00.000Z",
        noAutoChargeNotice: "Never auto-billed"
      },
      wave: { waitlistPosition: 7 },
      autoChargeOnExpiry: false,
      usagePct: 20,
      window5hPct: 12,
      windowWeeklyPct: 25,
      window5hResetsAt: "2027-03-05T20:00:00.000Z",
      fallbackActive: false,
      zdrVerified: true,
      modelTierBadges: {
        "acme/open-model": { badge: "included", label: "Included · ZDR", zdrVerified: true },
        "acme/frontier-model": { badge: "frontier", label: "Frontier", zdrVerified: false }
      },
      pools: [
        {
          modelId: "acme/open-model",
          limitUsd: 80,
          usedUsd: 16,
          usagePct: 20,
          badge: "included",
          badgeLabel: "Included · ZDR",
          zdrVerified: true
        }
      ]
    });
    expect(structured).toEqual({
      planTier: "pro",
      tierName: "Hosted Pro",
      promoActive: true,
      promoLabel: "Seasonal Pass",
      promoExpiresAt: "2027-04-01T00:00:00.000Z",
      noAutoChargeNotice: "Never auto-billed",
      waitlistPosition: 7,
      usagePct: 20,
      window5hPct: 12,
      window5hResetsAt: "2027-03-05T20:00:00.000Z",
      windowWeeklyPct: 25,
      windowResetsAt: "2027-03-05T20:00:00.000Z",
      fallbackActive: false,
      modelTierBadges: ["included", "frontier"],
      modelBadgesById: {
        "acme/open-model": "included",
        "acme/frontier-model": "frontier"
      },
      modelBadgeLabelsById: {
        "acme/open-model": "Included · ZDR",
        "acme/frontier-model": "Frontier"
      },
      badgeLabels: {
        included: "Included · ZDR",
        frontier: "Frontier"
      },
      zdrVerified: true,
      autoChargeAfterPromo: false,
      modelPools: [
        {
          modelId: "acme/open-model",
          allowanceUsd: 80,
          usedUsd: 16,
          usagePct: 20,
          badge: "included",
          badgeLabel: "Included · ZDR",
          zdrVerified: true
        }
      ]
    });

    // When window5hPct is null (no 5h cap) and windowResetsAt is omitted, fall back to windowWeeklyResetsAt
    // rather than an unused window5hResetsAt timestamp.
    const uncapped5h = parseOmegaBillingBundleStatus({
      plan_tier: "pro",
      usage_pct: 40,
      window_5h_pct: null,
      window_5h_resets_at: "2027-03-05T20:45:00.000Z",
      window_weekly_pct: 40,
      window_weekly_resets_at: "2027-03-10T00:00:00.000Z"
    });
    expect(uncapped5h?.window5hPct).toBeNull();
    expect(uncapped5h?.window5hResetsAt).toBe("2027-03-05T20:45:00.000Z");
    expect(uncapped5h?.windowWeeklyResetsAt).toBe("2027-03-10T00:00:00.000Z");
    expect(uncapped5h?.windowResetsAt).toBe("2027-03-10T00:00:00.000Z");
  });

  it("parses plan-agnostic comingSoon and comingSoonLabel in camelCase and snake_case", () => {
    const snake = parseOmegaBillingBundleStatus({
      plan_tier: "preview_plan",
      tier_name: "Model Bundles",
      coming_soon: true,
      coming_soon_label: "Coming soon"
    });
    expect(snake).toMatchObject({
      planTier: "preview_plan",
      tierName: "Model Bundles",
      comingSoon: true,
      comingSoonLabel: "Coming soon",
      promoActive: false,
      usagePct: 0,
      fallbackActive: false,
      zdrVerified: false
    });

    const camel = parseOmegaBillingBundleStatus({
      planTier: "preview_plan",
      comingSoon: false,
      comingSoonLabel: "Available now",
      usagePct: 12
    });
    expect(camel?.comingSoon).toBe(false);
    expect(camel?.comingSoonLabel).toBe("Available now");
    expect(camel?.usagePct).toBe(12);
  });
});
