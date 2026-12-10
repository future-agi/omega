import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaApiPromise,
  type OmegaRequestInit,
  type OmegaTransport
} from "./client.js";
import {
  COORDINATION_CLIENT_SURFACE,
  OmegaCodeCleanupsResource,
  OmegaCodeFleetsResource,
  OmegaCodeIntegrationsResource,
  OmegaCodePromotionsResource,
  OmegaCodePublishesResource,
  OmegaCodeReviewsResource,
  OmegaCodeWorktreesResource,
  OmegaPromotionsResource,
  OmegaRealtimeSessionsResource,
  OmegaSocietiesResource,
  type OmegaCodeCleanupListResponse,
  type OmegaCodeFleetCreateResponse,
  type OmegaCodeFleetHealthResponse,
  type OmegaCodeFleetListResponse,
  type OmegaCodeIntegrationListResponse,
  type OmegaCodePromotionListResponse,
  type OmegaCodePublishListResponse,
  type OmegaCodeReviewListResponse,
  type OmegaCodeWorktreeListResponse,
  type OmegaPromotionDecisionListResponse,
  type OmegaPromotionRollbackResponse,
  type OmegaPromotionVerificationResponse,
  type OmegaRealtimeEventsResponse,
  type OmegaRealtimeSessionListResponse,
  type OmegaSocietyLedgerResponse,
  type OmegaSocietyListResponse
} from "./coordination.js";

const EXPECTED_OPERATIONS = [
  ["codeWorktrees", "list", "GET", "/os/code-worktrees"],
  ["codeWorktrees", "get", "GET", "/os/code-worktrees/:runId"],
  ["codeWorktrees", "refresh", "POST", "/os/code-worktrees/:runId/refresh"],
  ["codeFleets", "health", "GET", "/os/code-fleet-health"],
  ["codeFleets", "list", "GET", "/os/code-fleets"],
  ["codeFleets", "create", "POST", "/os/code-fleets"],
  ["codeFleets", "get", "GET", "/os/code-fleets/:fleetRunId"],
  ["codeFleets", "refresh", "POST", "/os/code-fleets/:fleetRunId/refresh"],
  ["codeFleets", "listIntegrations", "GET", "/os/code-fleets/:fleetRunId/integrations"],
  ["codeFleets", "createIntegration", "POST", "/os/code-fleets/:fleetRunId/integrations"],
  ["codeIntegrations", "list", "GET", "/os/code-integrations"],
  ["codeIntegrations", "get", "GET", "/os/code-integrations/:integrationRunId"],
  ["codeIntegrations", "listReviews", "GET", "/os/code-integrations/:integrationRunId/reviews"],
  ["codeIntegrations", "createReview", "POST", "/os/code-integrations/:integrationRunId/reviews"],
  ["codeIntegrations", "listPromotions", "GET", "/os/code-integrations/:integrationRunId/promotions"],
  ["codeIntegrations", "createPromotion", "POST", "/os/code-integrations/:integrationRunId/promotions"],
  ["codeIntegrations", "listPublishes", "GET", "/os/code-integrations/:integrationRunId/publishes"],
  ["codeIntegrations", "createPublish", "POST", "/os/code-integrations/:integrationRunId/publishes"],
  ["codeIntegrations", "listCleanups", "GET", "/os/code-integrations/:integrationRunId/cleanups"],
  ["codeIntegrations", "createCleanup", "POST", "/os/code-integrations/:integrationRunId/cleanups"],
  ["codeReviews", "list", "GET", "/os/code-reviews"],
  ["codeReviews", "get", "GET", "/os/code-reviews/:reviewRunId"],
  ["codeReviews", "decide", "POST", "/os/code-reviews/:reviewRunId/decisions"],
  ["codePromotions", "list", "GET", "/os/code-promotions"],
  ["codePromotions", "get", "GET", "/os/code-promotions/:promotionRunId"],
  ["codePublishes", "list", "GET", "/os/code-publishes"],
  ["codePublishes", "get", "GET", "/os/code-publishes/:publishRunId"],
  ["codeCleanups", "list", "GET", "/os/code-cleanups"],
  ["codeCleanups", "get", "GET", "/os/code-cleanups/:cleanupRunId"],
  ["realtimeSessions", "list", "GET", "/os/realtime/sessions"],
  ["realtimeSessions", "get", "GET", "/os/realtime/sessions/:id"],
  ["realtimeSessions", "listEvents", "GET", "/os/realtime/sessions/:id/events"],
  ["realtimeSessions", "listReceipts", "GET", "/os/realtime/sessions/:id/receipts"],
  ["societies", "list", "GET", "/os/society"],
  ["societies", "listLedger", "GET", "/os/society/:id/ledger"],
  ["societies", "getRoster", "GET", "/os/society/:id/roster"],
  ["societies", "listCommitments", "GET", "/os/society/:id/commitments"],
  ["promotions", "list", "GET", "/os/promotions"],
  ["promotions", "verify", "GET", "/os/promotions/verify"],
  ["promotions", "get", "GET", "/os/promotions/:id"],
  ["promotions", "rollback", "POST", "/os/promotions/:id/rollback"]
] as const;

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(body: unknown = { ok: true }): { readonly fn: typeof fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", "x-request-id": "request-1" }
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

class FetchBackedTestTransport implements OmegaTransport {
  readonly requests: OmegaRequestInit[] = [];

  constructor(private readonly fetcher: typeof fetch) {}

  request<T>(init: OmegaRequestInit): OmegaApiPromise<T> {
    this.requests.push(init);
    return new OmegaApiPromise<T>(async () => {
      const response = await this.fetch(init);
      return {
        data: await response.json() as T,
        requestId: response.headers.get("x-request-id") ?? undefined,
        receipt: undefined,
        response,
        replayed: false
      };
    });
  }

  requestRaw(init: OmegaRequestInit): Promise<Response> {
    this.requests.push(init);
    return this.fetch(init);
  }

  private fetch(init: OmegaRequestInit): Promise<Response> {
    const url = new URL(init.path, "https://api.omega.test");
    for (const [name, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers = new Headers(init.headers);
    if (init.idempotencyKey !== undefined) headers.set("idempotency-key", init.idempotencyKey);
    return this.fetcher(url, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {})
    });
  }
}

function resources(transport: OmegaTransport) {
  return {
    codeWorktrees: new OmegaCodeWorktreesResource(transport),
    codeFleets: new OmegaCodeFleetsResource(transport),
    codeIntegrations: new OmegaCodeIntegrationsResource(transport),
    codeReviews: new OmegaCodeReviewsResource(transport),
    codePromotions: new OmegaCodePromotionsResource(transport),
    codePublishes: new OmegaCodePublishesResource(transport),
    codeCleanups: new OmegaCodeCleanupsResource(transport),
    realtimeSessions: new OmegaRealtimeSessionsResource(transport),
    societies: new OmegaSocietiesResource(transport),
    promotions: new OmegaPromotionsResource(transport)
  };
}

describe("managed coordination SDK", () => {
  it("locks the exact 10-resource, 35-path, 41-operation inventory", () => {
    const actual = Object.entries(COORDINATION_CLIENT_SURFACE).flatMap(([resource, verbs]) =>
      Object.entries(verbs).map(([verb, spec]) => [resource, verb, spec.method, spec.path])
    );

    expect(Object.keys(COORDINATION_CLIENT_SURFACE)).toHaveLength(10);
    expect(actual).toEqual(EXPECTED_OPERATIONS);
    expect(actual).toHaveLength(41);
    expect(new Set(actual.map(([, , , path]) => path)).size).toBe(35);
    expect(new Set(actual.map(([, , method, path]) => `${method} ${path}`)).size).toBe(41);
  });

  it("keeps every facade prototype exactly aligned with its advertised resource verbs", () => {
    const facade = resources(new FetchBackedTestTransport(stubFetch().fn));

    for (const [resource, instance] of Object.entries(facade)) {
      const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(instance)).filter((name) => name !== "constructor");
      expect(methods, resource).toEqual(Object.keys(COORDINATION_CLIENT_SURFACE[resource as keyof typeof COORDINATION_CLIENT_SURFACE]));
    }
  });

  it("provides typed defaults across every coordination plane", () => {
    const facade = resources(new FetchBackedTestTransport(stubFetch().fn));

    expectTypeOf(facade.codeWorktrees.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodeWorktreeListResponse>>();
    expectTypeOf(facade.codeFleets.health()).toEqualTypeOf<OmegaApiPromise<OmegaCodeFleetHealthResponse>>();
    expectTypeOf(facade.codeFleets.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodeFleetListResponse>>();
    expectTypeOf(facade.codeIntegrations.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodeIntegrationListResponse>>();
    expectTypeOf(facade.codeReviews.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodeReviewListResponse>>();
    expectTypeOf(facade.codePromotions.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodePromotionListResponse>>();
    expectTypeOf(facade.codePublishes.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodePublishListResponse>>();
    expectTypeOf(facade.codeCleanups.list()).toEqualTypeOf<OmegaApiPromise<OmegaCodeCleanupListResponse>>();
    expectTypeOf(facade.realtimeSessions.list()).toEqualTypeOf<OmegaApiPromise<OmegaRealtimeSessionListResponse>>();
    expectTypeOf(facade.realtimeSessions.listEvents("session")).toEqualTypeOf<OmegaApiPromise<OmegaRealtimeEventsResponse>>();
    expectTypeOf(facade.societies.list()).toEqualTypeOf<OmegaApiPromise<OmegaSocietyListResponse>>();
    expectTypeOf(facade.societies.listLedger("society")).toEqualTypeOf<OmegaApiPromise<OmegaSocietyLedgerResponse>>();
    expectTypeOf(facade.promotions.list()).toEqualTypeOf<OmegaApiPromise<OmegaPromotionDecisionListResponse>>();
    expectTypeOf(facade.promotions.verify()).toEqualTypeOf<OmegaApiPromise<OmegaPromotionVerificationResponse>>();
    expectTypeOf(facade.promotions.rollback("decision", { reason: "bad build", actor: "operator" }))
      .toEqualTypeOf<OmegaApiPromise<OmegaPromotionRollbackResponse>>();
  });

  it("encodes code paths, request bodies, canonical filters, aliases, and request options", async () => {
    const { fn, calls } = stubFetch({ schemaVersion: "omega-os-code-fleet/v0" });
    const transport = new FetchBackedTestTransport(fn);
    const facade = resources(transport);
    const controller = new AbortController();

    await facade.codeWorktrees.list(
      {
        status: "awaiting_approval",
        agentId: "agent/canonical",
        agent: "agent legacy",
        workItemId: "work/canonical",
        "work-item-id": "work legacy"
      },
      { headers: { "x-tenant": "acme" }, signal: controller.signal, maxRetries: 0, timeout: 1234 }
    );
    const fleet = await facade.codeFleets.create(
      {
        objective: "Ship",
        lanes: [{
          laneId: "lane-1",
          agentId: "agent-1",
          repoRoot: "/repo",
          objective: "Implement",
          taskInput: { kind: "agent-goal", goal: "Implement" },
          verificationStep: { command: "pnpm", args: ["test"] },
          writeScope: ["packages/sdk/src/**"]
        }],
        deployAgents: false
      },
      { idempotencyKey: "fleet-key" }
    );
    await facade.codeIntegrations.list({
      status: "merged",
      fleetRunId: "fleet/canonical",
      "fleet-run-id": "fleet legacy"
    });
    await facade.codeReviews.list({
      status: "approved",
      integrationRunId: "integration/canonical",
      "integration-run-id": "integration legacy",
      fleetRunId: "fleet/canonical",
      "fleet-run-id": "fleet legacy",
      reviewerId: "reviewer/canonical",
      "reviewer-id": "reviewer legacy"
    });
    await facade.codeIntegrations.createPublish("integration/one", {
      publisherId: "publisher-1",
      title: "Release",
      remoteName: "origin",
      openPr: { base: "main", owner: "omega", repo: "core" }
    });

    expectTypeOf(fleet).toEqualTypeOf<OmegaCodeFleetCreateResponse>();
    expect(calls[0]!.url).toBe(
      "https://api.omega.test/os/code-worktrees?status=awaiting_approval&agentId=agent%2Fcanonical&agent=agent+legacy&workItemId=work%2Fcanonical&work-item-id=work+legacy"
    );
    expect((calls[0]!.init.headers as Headers).get("x-tenant")).toBe("acme");
    expect(calls[0]!.init.signal).toBe(controller.signal);
    expect(calls[1]!.url).toBe("https://api.omega.test/os/code-fleets");
    expect((calls[1]!.init.headers as Headers).get("idempotency-key")).toBe("fleet-key");
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ objective: "Ship", deployAgents: false });
    expect(calls[2]!.url).toBe(
      "https://api.omega.test/os/code-integrations?status=merged&fleetRunId=fleet%2Fcanonical&fleet-run-id=fleet+legacy"
    );
    expect(calls[3]!.url).toBe(
      "https://api.omega.test/os/code-reviews?status=approved&integrationRunId=integration%2Fcanonical&integration-run-id=integration+legacy&fleetRunId=fleet%2Fcanonical&fleet-run-id=fleet+legacy&reviewerId=reviewer%2Fcanonical&reviewer-id=reviewer+legacy"
    );
    expect(calls[4]!.url).toBe("https://api.omega.test/os/code-integrations/integration%2Fone/publishes");
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({
      publisherId: "publisher-1",
      title: "Release",
      remoteName: "origin",
      openPr: { base: "main", owner: "omega", repo: "core" }
    });
    expect(transport.requests[0]).toMatchObject({ maxRetries: 0, timeout: 1234 });
  });

  it("encodes scoped child filters, cursors, pagination, and governed rollback exactly", async () => {
    const { fn, calls } = stubFetch({ ok: true });
    const facade = resources(new FetchBackedTestTransport(fn));

    await facade.codeIntegrations.listReviews("integration/review", {
      status: "requested",
      fleetRunId: "fleet/1",
      "fleet-run-id": "fleet old",
      reviewerId: "reviewer/1",
      "reviewer-id": "reviewer old"
    });
    await facade.codeIntegrations.listPromotions("integration/promotion", {
      status: "promoted",
      fleetRunId: "fleet/2",
      "fleet-run-id": "fleet old 2"
    });
    await facade.realtimeSessions.list({ limit: 20, offset: 40 });
    await facade.realtimeSessions.listEvents("session/1", { since: -1, limit: 100 });
    await facade.societies.listLedger("society/1", { since: 9, limit: 25 });
    await facade.promotions.list({ subjectKind: "agent/process", decision: "promote", limit: 10, offset: 2 });
    await facade.promotions.rollback(
      "promo/1",
      { reason: "verification regressed", actor: "release/operator" },
      { idempotencyKey: "rollback-key" }
    );

    expect(calls.map(({ url }) => url)).toEqual([
      "https://api.omega.test/os/code-integrations/integration%2Freview/reviews?status=requested&fleetRunId=fleet%2F1&fleet-run-id=fleet+old&reviewerId=reviewer%2F1&reviewer-id=reviewer+old",
      "https://api.omega.test/os/code-integrations/integration%2Fpromotion/promotions?status=promoted&fleetRunId=fleet%2F2&fleet-run-id=fleet+old+2",
      "https://api.omega.test/os/realtime/sessions?limit=20&offset=40",
      "https://api.omega.test/os/realtime/sessions/session%2F1/events?since=-1&limit=100",
      "https://api.omega.test/os/society/society%2F1/ledger?since=9&limit=25",
      "https://api.omega.test/os/promotions?subjectKind=agent%2Fprocess&decision=promote&limit=10&offset=2",
      "https://api.omega.test/os/promotions/promo%2F1/rollback"
    ]);
    expect(calls[6]!.init.method).toBe("POST");
    expect((calls[6]!.init.headers as Headers).get("idempotency-key")).toBe("rollback-key");
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual({
      reason: "verification regressed",
      actor: "release/operator"
    });
  });
});
