import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { OmegaClient, OMEGA_CLIENT_SURFACE, type OmegaApiPromise } from "./client.js";
import {
  OmegaAuditResource,
  OmegaBrowserResource,
  OmegaDevicesResource,
  OmegaMemoryAdminResource,
  OmegaProcessesResource,
  OmegaRepoAdminResource,
  OmegaRuntimeResource,
  OmegaSandboxAdminResource,
  OmegaWorkersResource,
  RUNTIME_ADMIN_CLIENT_SURFACE,
  type OmegaAuditListResponse,
  type OmegaBrowserSessionsResponse,
  type OmegaDevicesResponse,
  type OmegaGlobalSelfImproveMetricsResponse,
  type OmegaMemoryEventsResponse,
  type OmegaProcessListResponse,
  type OmegaRepoSelfImproveResponse,
  type OmegaRuntimePlaneSnapshot,
  type OmegaRuntimeStatus,
  type OmegaSandboxFilesResponse,
  type OmegaWorkersResponse
} from "./runtime-admin.js";

type RecordedRequest = { readonly url: string; readonly init: RequestInit | undefined };

function clientHarness(): { readonly client: OmegaClient; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    const body = url.endsWith("/os/audit/integrity")
      ? { schemaVersion: "omega-os-authz/v1", ok: true, length: 0 }
      : url.includes("/os/audit?")
        ? { schemaVersion: "omega-os-authz/v1", ok: true, count: 0, entries: [], page: { limit: 25, hasMore: false } }
        : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  return {
    client: new OmegaClient({ baseUrl: "https://runtime.example.test", apiKey: "operator-key", fetch: fetchStub as typeof fetch, maxRetries: 0 }),
    requests
  };
}

function operations(surface: Record<string, Record<string, { readonly method: string; readonly path: string }>>): string[] {
  return Object.values(surface)
    .flatMap((resource) => Object.values(resource))
    .map((route) => `${route.method} ${route.path}`)
    .sort();
}

describe("RUNTIME_ADMIN_CLIENT_SURFACE", () => {
  it("locks the exact 54-operation server-only runtime inventory", () => {
    expect(operations(RUNTIME_ADMIN_CLIENT_SURFACE)).toEqual([
      "GET /os",
      "GET /os/artifacts",
      "GET /os/audit",
      "GET /os/audit/integrity",
      "GET /os/browser/sessions",
      "GET /os/browser/sessions/:id",
      "GET /os/browser/sessions/:id/actions",
      "GET /os/browser/sessions/:id/captures/:sha",
      "GET /os/browser/sessions/:id/stream",
      "GET /os/browser/sessions/:id/vnc",
      "GET /os/devices",
      "GET /os/memory",
      "GET /os/memory/consolidation",
      "GET /os/memory/events",
      "GET /os/memory/node",
      "GET /os/memory/recall",
      "GET /os/memory/timeline",
      "GET /os/processes",
      "GET /os/processes/:id",
      "GET /os/processes/:id/events",
      "GET /os/realtime",
      "GET /os/repos/:id/self-improve",
      "GET /os/sandboxes/:id/file",
      "GET /os/sandboxes/:id/files",
      "GET /os/sandboxes/:id/services",
      "GET /os/sandboxes/:id/services/:serviceId/logs",
      "GET /os/self-improve/metrics",
      "GET /os/status",
      "GET /os/workers",
      "POST /os/browser/sessions/:id/input",
      "POST /os/browser/sessions/:id/stream-token",
      "POST /os/browser/sessions/:id/tabs",
      "POST /os/memory/events/:id/delete",
      "POST /os/memory/events/:id/redact",
      "POST /os/memory/node",
      "POST /os/memory/node/delete",
      "POST /os/memory/node/grant",
      "POST /os/memory/node/redact",
      "POST /os/memory/node/revoke",
      "POST /os/processes/:id/kill",
      "POST /os/processes/:id/pause",
      "POST /os/processes/:id/resume",
      "POST /os/processes/:id/retry",
      "POST /os/processes/:id/stop",
      "POST /os/repos/:id/self-improve",
      "POST /os/sandboxes/:id/destroy",
      "POST /os/sandboxes/:id/hibernate",
      "POST /os/sandboxes/:id/resume",
      "POST /os/sandboxes/:id/services",
      "POST /os/sandboxes/:id/services/:serviceId/preview-token",
      "POST /os/sandboxes/:id/services/:serviceId/stop",
      "POST /os/workers/resize",
      "PUT /os/sandboxes/:id/file"
    ]);
  });

  it("is composed into OMEGA_CLIENT_SURFACE without changing any resource descriptor", () => {
    for (const [resource, routes] of Object.entries(RUNTIME_ADMIN_CLIENT_SURFACE)) {
      expect(OMEGA_CLIENT_SURFACE[resource as keyof typeof OMEGA_CLIENT_SURFACE]).toEqual(routes);
    }
  });

  it("leaves the promotions coordination surface to its owning SDK module", () => {
    expect(operations(RUNTIME_ADMIN_CLIENT_SURFACE).some((operation) => operation.includes("/os/promotions"))).toBe(false);
  });
});

describe("runtime admin facades", () => {
  it("publishes concrete default result types for every resource facade", () => {
    const { client } = clientHarness();
    expectTypeOf(new OmegaRuntimeResource(client).overview()).toEqualTypeOf<Promise<Response>>();
    expectTypeOf(new OmegaRuntimeResource(client).status()).toEqualTypeOf<OmegaApiPromise<OmegaRuntimeStatus>>();
    expectTypeOf(new OmegaRuntimeResource(client).realtimePlane()).toEqualTypeOf<OmegaApiPromise<OmegaRuntimePlaneSnapshot>>();
    expectTypeOf(new OmegaProcessesResource(client).list()).toEqualTypeOf<OmegaApiPromise<OmegaProcessListResponse>>();
    expectTypeOf(new OmegaBrowserResource(client).list()).toEqualTypeOf<OmegaApiPromise<OmegaBrowserSessionsResponse>>();
    expectTypeOf(new OmegaSandboxAdminResource(client).files("sandbox")).toEqualTypeOf<OmegaApiPromise<OmegaSandboxFilesResponse>>();
    expectTypeOf(new OmegaMemoryAdminResource(client).events()).toEqualTypeOf<OmegaApiPromise<OmegaMemoryEventsResponse>>();
    expectTypeOf(new OmegaWorkersResource(client).get()).toEqualTypeOf<OmegaApiPromise<OmegaWorkersResponse>>();
    expectTypeOf(new OmegaDevicesResource(client).list()).toEqualTypeOf<OmegaApiPromise<OmegaDevicesResponse>>();
    expectTypeOf(new OmegaRepoAdminResource(client).getSelfImprove("repo")).toEqualTypeOf<OmegaApiPromise<OmegaRepoSelfImproveResponse>>();
    expectTypeOf(new OmegaRepoAdminResource(client).selfImproveMetrics()).toEqualTypeOf<OmegaApiPromise<OmegaGlobalSelfImproveMetricsResponse>>();
    expectTypeOf(new OmegaAuditResource(client).list()).toEqualTypeOf<OmegaApiPromise<OmegaAuditListResponse>>();
  });

  it("builds encoded runtime routes and omission-preserving query strings through live fetch", async () => {
    const { client, requests } = clientHarness();
    const runtime = new OmegaRuntimeResource(client);
    await runtime.overview();
    await runtime.status();
    await runtime.realtimePlane();
    await new OmegaProcessesResource(client).list({ parentId: "parent/id", stale: false, offset: 0, limit: 25 });
    await new OmegaProcessesResource(client).events("process/a b", { since: -1, limit: 10 });
    await new OmegaSandboxAdminResource(client).readFile("sandbox/a", { path: "src/a b.ts", maxBytes: 4096 });
    await new OmegaMemoryAdminResource(client).recall({ principal: "agent:one", scope: "org:a/team:b", q: "release", tokenBudget: 1200, staleScoreFloor: 0 });
    await new OmegaDevicesResource(client).list({ class: "model", q: "vertex ai" });
    const repoAdmin = new OmegaRepoAdminResource(client);
    await repoAdmin.getSelfImprove("repo/a");
    await repoAdmin.selfImproveMetrics();
    const audit = new OmegaAuditResource(client);
    await audit.list({ limit: 25, cursor: "oapc1.page/older+one" });
    await audit.verifyIntegrity();

    expect(requests.map((request) => request.url)).toEqual([
      "https://runtime.example.test/os",
      "https://runtime.example.test/os/status",
      "https://runtime.example.test/os/realtime",
      "https://runtime.example.test/os/processes?parentId=parent%2Fid&stale=false&offset=0&limit=25",
      "https://runtime.example.test/os/processes/process%2Fa%20b/events?since=-1&limit=10",
      "https://runtime.example.test/os/sandboxes/sandbox%2Fa/file?path=src%2Fa%20b.ts&maxBytes=4096",
      "https://runtime.example.test/os/memory/recall?principal=agent%3Aone&scope=org%3Aa%2Fteam%3Ab&q=release&tokenBudget=1200&staleScoreFloor=0",
      "https://runtime.example.test/os/devices?class=model&q=vertex%20ai",
      "https://runtime.example.test/os/repos/repo%2Fa/self-improve",
      "https://runtime.example.test/os/self-improve/metrics",
      "https://runtime.example.test/os/audit?limit=25&cursor=oapc1.page%2Folder%2Bone",
      "https://runtime.example.test/os/audit/integrity"
    ]);
    expect(new Headers(requests[0]?.init?.headers).get("accept")).toBe("text/html");
  });

  it("accepts strict legacy and paged audit envelopes and rejects malformed ENVELOPES (not tampered ledgers)", async () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const authorization = {
      protocol: "omega-operation-authorization/v0",
      authorizationId: "authz-1",
      fingerprint: "fingerprint-1",
      at: "2026-07-11T00:00:00.000Z",
      principalId: "os-operator",
      action: "kill",
      resource: "process",
      decision: "allow",
      reasons: []
    };
    const entries = [
      {
        entryId: "audit-000000000000-a",
        recordedAt: "2026-07-11T00:00:00.000Z",
        authorization,
        previousHash: null,
        hash: hashA,
        alg: "hmac-sha256"
      },
      {
        entryId: "audit-000000000001-b",
        recordedAt: "2026-07-11T00:00:01.000Z",
        authorization: { ...authorization, authorizationId: "authz-2" },
        previousHash: hashA,
        hash: hashB,
        alg: "hmac-sha256"
      }
    ];
    const bodies: unknown[] = [
      { schemaVersion: "omega-os-authz/v1", ok: true, count: 2, entries },
      {
        schemaVersion: "omega-os-authz/v1",
        ok: true,
        count: 5,
        entries,
        page: { limit: 2, hasMore: true, nextCursor: "oapc1.next" }
      },
      { schemaVersion: "omega-os-authz/v1", ok: true, count: 3, entries },
      {
        schemaVersion: "omega-os-authz/v1",
        ok: true,
        count: 2,
        entries,
        page: { limit: 1_001, hasMore: false }
      },
      {
        schemaVersion: "omega-os-authz/v1",
        ok: true,
        count: 2,
        entries: [entries[0], { ...entries[1], previousHash: "c".repeat(64) }]
      },
      { schemaVersion: "omega-os-authz/v1", ok: true, count: 2, entries: [entries[0], { ...entries[1], hash: "not-a-digest" }] }
    ];
    const fetchStub = vi.fn(async () =>
      new Response(JSON.stringify(bodies.shift()), { status: 200, headers: { "content-type": "application/json" } })
    );
    const client = new OmegaClient({ baseUrl: "https://runtime.example.test", apiKey: "operator-key", fetch: fetchStub as typeof fetch, maxRetries: 0 });
    const audit = new OmegaAuditResource(client);

    await expect(audit.list()).resolves.toMatchObject({ count: 2 });
    await expect(audit.list({ limit: 2 })).resolves.toMatchObject({ page: { hasMore: true } });
    await expect(audit.list()).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
    await expect(audit.list({ limit: 1_000 })).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
    // ROUND 5, GATE-CMP-017. This body — entry 2's `previousHash` rewritten so it no longer links —
    // used to be asserted here as a REJECTION, under a test name that called a tampered ledger
    // "malformed chain data". It is not malformed; it is the ledger after exactly the tamper the
    // product detects and reports as `previous_hash_mismatch`. Rejecting it threw away the records the
    // operator asked for at the one moment they matter, so the break reached them as a client-side
    // error instead of as the evidence. It now ARRIVES, unaltered, and `verifyIntegrity()` — which
    // holds the key and the anchor this client does not — remains the surface that judges the chain.
    await expect(audit.list()).resolves.toMatchObject({ count: 2 });
    // The SHAPE is unchanged and still binds: a hash that is not a digest is still a malformed row.
    await expect(audit.list()).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
  });

  it("requires an integrity break only for a failed audit-chain verification", async () => {
    const bodies: unknown[] = [
      { schemaVersion: "omega-os-authz/v1", ok: true, length: 2 },
      {
        schemaVersion: "omega-os-authz/v1",
        ok: false,
        length: 2,
        firstBreak: { index: 1, entryId: "audit-1", reason: "hash_mismatch", message: "changed" }
      },
      { schemaVersion: "omega-os-authz/v1", ok: false, length: 2 },
      {
        schemaVersion: "omega-os-authz/v1",
        ok: true,
        length: 2,
        firstBreak: { index: 1, entryId: "audit-1", reason: "hash_mismatch", message: "changed" }
      }
    ];
    const fetchStub = vi.fn(async () =>
      new Response(JSON.stringify(bodies.shift()), { status: 200, headers: { "content-type": "application/json" } })
    );
    const audit = new OmegaAuditResource(
      new OmegaClient({ baseUrl: "https://runtime.example.test", apiKey: "operator-key", fetch: fetchStub as typeof fetch, maxRetries: 0 })
    );

    await expect(audit.verifyIntegrity()).resolves.toMatchObject({ ok: true, length: 2 });
    await expect(audit.verifyIntegrity()).resolves.toMatchObject({ ok: false, firstBreak: { index: 1 } });
    await expect(audit.verifyIntegrity()).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
    await expect(audit.verifyIntegrity()).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
  });

  /**
   * GATE-CMP-017. GATE-CMP-001 taught the verifier to catch a TRUNCATED ledger (`length_anchor_mismatch`)
   * — the one mutation a hash chain is structurally blind to. That break could not cross this boundary:
   * the validator's closed reason list predated it, so an operator asking the SDK "is my control ledger
   * intact?" after exactly that attack was told the RESPONSE was malformed, not that the ledger was.
   *
   * These cases pin both halves: the named reason crosses, and so does one this build has never seen,
   * because the runtime's verifier ships on its own cadence and the next reason must not re-break this.
   */
  it("carries a chain break whose reason this build did not ship with — a truncated ledger, and a future reason", async () => {
    const breakOf = (reason: string) => ({
      schemaVersion: "omega-os-authz/v1",
      ok: false,
      length: 3,
      firstBreak: {
        index: 3,
        entryId: "audit-000000000004-358fc22f96ea",
        reason,
        message: "The ledger holds 3 entries but the signed anchor commits to 5; the 2 newest entries were removed"
      }
    });
    const bodies: unknown[] = [
      breakOf("length_anchor_mismatch"),
      breakOf("some_reason_added_after_this_sdk_was_published"),
      // Still malformed: `reason` is a label, but it must BE one.
      { ...breakOf("x"), firstBreak: { ...breakOf("x").firstBreak, reason: "" } },
      { ...breakOf("x"), firstBreak: { ...breakOf("x").firstBreak, reason: 7 } }
    ];
    const fetchStub = vi.fn(async () =>
      new Response(JSON.stringify(bodies.shift()), { status: 200, headers: { "content-type": "application/json" } })
    );
    const audit = new OmegaAuditResource(
      new OmegaClient({ baseUrl: "https://runtime.example.test", apiKey: "operator-key", fetch: fetchStub as typeof fetch, maxRetries: 0 })
    );

    await expect(audit.verifyIntegrity()).resolves.toMatchObject({ ok: false, firstBreak: { reason: "length_anchor_mismatch" } });
    await expect(audit.verifyIntegrity()).resolves.toMatchObject({
      ok: false,
      firstBreak: { reason: "some_reason_added_after_this_sdk_was_published" }
    });
    await expect(audit.verifyIntegrity()).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
    await expect(audit.verifyIntegrity()).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
  });

  it("uses the explicit stream token without leaking the operator bearer on pre-Bearer routes", async () => {
    const { client, requests } = clientHarness();
    const browser = new OmegaBrowserResource(client);
    await browser.stream("session/a", "stream secret");
    await browser.input("session/a", "stream secret", [{ type: "key", key: "Enter", keyAction: "down" }]);
    await browser.tabs("session/a", "stream secret", { action: "navigate", url: "https://example.test" });

    expect(requests.map((request) => request.url)).toEqual([
      "https://runtime.example.test/os/browser/sessions/session%2Fa/stream?token=stream%20secret",
      "https://runtime.example.test/os/browser/sessions/session%2Fa/input?token=stream%20secret",
      "https://runtime.example.test/os/browser/sessions/session%2Fa/tabs?token=stream%20secret"
    ]);
    for (const request of requests) {
      const headers = new Headers(request.init?.headers);
      expect(headers.has("authorization")).toBe(false);
    }
    expect(requests[1]?.init?.body).toBe(JSON.stringify({ events: [{ type: "key", key: "Enter", keyAction: "down" }] }));
  });

  it("propagates mutation options and sends only declared request data", async () => {
    const { client, requests } = clientHarness();
    await new OmegaSandboxAdminResource(client).startService(
      "sandbox/a",
      {
        id: "preview",
        command: "pnpm",
        argv: ["dev"],
        ports: [{ containerPort: 4173, protocol: "http" }],
        env: { NODE_ENV: "production" },
        secretKeys: ["GITHUB_TOKEN"]
      },
      { idempotencyKey: "runtime-admin-test", maxRetries: 0, timeout: 5_000, headers: { "x-test-scope": "sdk" } }
    );
    await new OmegaWorkersResource(client).resize(8, { idempotencyKey: "resize-test", maxRetries: 0 });

    const first = requests[0];
    expect(first?.url).toBe("https://runtime.example.test/os/sandboxes/sandbox%2Fa/services");
    expect(new Headers(first?.init?.headers).get("idempotency-key")).toBe("runtime-admin-test");
    expect(new Headers(first?.init?.headers).get("x-test-scope")).toBe("sdk");
    expect(JSON.parse(String(first?.init?.body))).toEqual({
      id: "preview",
      command: "pnpm",
      argv: ["dev"],
      ports: [{ containerPort: 4173, protocol: "http" }],
      env: { NODE_ENV: "production" },
      secretKeys: ["GITHUB_TOKEN"]
    });
    expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({ workerCount: 8 });
    expect(new Headers(requests[1]?.init?.headers).get("idempotency-key")).toBe("resize-test");
  });
});
