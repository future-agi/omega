import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { OmegaClient, OMEGA_CLIENT_SURFACE, resolveOmegaClientRoute, type OmegaApiPromise } from "./client.js";
import type {
  OmegaBillingAccountsPage,
  OmegaBillingAggregatedUsage,
  OmegaBillingCheckout,
  OmegaBillingEntitlementDecision,
  OmegaBillingIntegrity,
  OmegaBillingPlanCatalog,
  OmegaBillingToolChargeResult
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
});
