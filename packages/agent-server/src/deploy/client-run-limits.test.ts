import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch answering the hosted control-plane deployment routes (OpenAPI v1)
// e789d749): getWorkspaceDeployment (its runLimits field) and putWorkspaceDeploymentRunLimits. No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const DETAIL = `${BASE}/workspace/deployments/${ID}`;
const RUN_LIMITS = `${DETAIL}/run-limits`;
const VERSION = "omega-workspace-deployments/v1";

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

function deployment(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: VERSION, request_id: `req_${"0".repeat(32)}`, id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null,
    message: null, liveRevision: 2, revisionCount: 2, createdAt: "2026-11-16T10:00:00.000Z", updatedAt: "2026-11-16T10:05:00.000Z",
    revisions: [], operation: null, ...overrides
  };
}

/** The run-limits client methods, typed loosely so these tests load before the methods exist. */
type RunLimitsClient = {
  runLimits(id: string): Promise<unknown>;
  changeRunLimits(id: string, limits: unknown, options?: unknown): Promise<unknown>;
};
function limitsOf(client: DeploymentClient): RunLimitsClient {
  return client as unknown as RunLimitsClient;
}

describe("DeploymentClient: run limits", () => {
  it("runLimits reads GET {id} once, with the bearer and no Idempotency-Key, and keeps only the two limits", async () => {
    const { calls, client } = recorder(() => json(deployment({ runLimits: { perReplica: 8, queueDepth: 100 } })));
    expect(await limitsOf(client).runLimits(ID)).toEqual({ perReplica: 8, queueDepth: 100 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(DETAIL);
    expect(calls[0]!.init.method).toBe("GET");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(calls[0], "idempotency-key")).toBeNull();
  });

  it("runLimits answers null when the record's runLimits is null or absent", async () => {
    for (const answer of [deployment({ runLimits: null }), deployment()]) {
      const { client } = recorder(() => json(answer));
      expect(await limitsOf(client).runLimits(ID)).toBeNull();
    }
  });

  it("runLimits refuses limits outside the contract's bounds or shape as an invalid response", async () => {
    for (const runLimits of [{ perReplica: 0, queueDepth: 0 }, { perReplica: 1001, queueDepth: 0 }, { perReplica: 1.5, queueDepth: 0 },
      { perReplica: 1, queueDepth: -1 }, { perReplica: 1, queueDepth: 10_001 }, { perReplica: 1 }, { perReplica: 1, queueDepth: 0, extra: 1 }, "8", []]) {
      const { client } = recorder(() => json(deployment({ runLimits })));
      expect((await failure(limitsOf(client).runLimits(ID))).code, JSON.stringify(runLimits)).toBe("invalid_response");
    }
    const other = recorder(() => json(deployment({ id: "dep-ffffffffffffffff", runLimits: null })));
    expect((await failure(limitsOf(other.client).runLimits(ID))).code).toBe("invalid_response");
  });

  it("changeRunLimits sends ONE PUT {id}/run-limits of { runLimits } with the given Idempotency-Key and answers the reply's limits", async () => {
    const { calls, client } = recorder(() => json(deployment({ runLimits: { perReplica: 4, queueDepth: 0 }, accessToken: "never-kept" })));
    const changed = await limitsOf(client).changeRunLimits(ID, { perReplica: 4, queueDepth: 0 }, { idempotencyKey: "retry-limits-1" }) as Record<string, unknown>;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(RUN_LIMITS);
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ runLimits: { perReplica: 4, queueDepth: 0 } });
    expect(header(calls[0], "idempotency-key")).toBe("retry-limits-1");
    expect(header(calls[0], "content-type")).toBe("application/json");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(changed.runLimits).toEqual({ perReplica: 4, queueDepth: 0 });
    expect((changed.deployment as Record<string, unknown>).id).toBe(ID);
    expect(JSON.stringify(changed)).not.toContain("never-kept");
  });

  it("changeRunLimits(null) clears the policy with { runLimits: null } and a fresh key per call", async () => {
    const { calls, client } = recorder(() => json(deployment({ runLimits: null })));
    const first = await limitsOf(client).changeRunLimits(ID, null) as Record<string, unknown>;
    await limitsOf(client).changeRunLimits(ID, null);
    expect(first.runLimits).toBeNull();
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ runLimits: null });
    const keys = calls.map((call) => header(call, "idempotency-key"));
    expect(keys[0]).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("changeRunLimits refuses limits outside perReplica 1..1000 and queueDepth 0..10000 before any request", async () => {
    for (const limits of [{ perReplica: 0, queueDepth: 0 }, { perReplica: 1001, queueDepth: 0 }, { perReplica: 2.5, queueDepth: 0 },
      { perReplica: 1, queueDepth: -1 }, { perReplica: 1, queueDepth: 10_001 }, { perReplica: Number.NaN, queueDepth: 0 }, { perReplica: 1 },
      { queueDepth: 1 }, { perReplica: 1, queueDepth: 0, extra: true }, "1", undefined]) {
      const { calls, client } = recorder(() => json(deployment()));
      expect((await failure(limitsOf(client).changeRunLimits(ID, limits))).code, JSON.stringify(limits)).toBe("invalid_request");
      expect(calls).toHaveLength(0);
    }
    const { calls, client } = recorder(() => json(deployment()));
    expect((await failure(limitsOf(client).changeRunLimits(ID, null, { idempotencyKey: " padded " }))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("changeRunLimits refuses a reply without the contract's schemaVersion, for another deployment, or with bad limits", async () => {
    for (const answer of [deployment({ schemaVersion: undefined, runLimits: null }), deployment({ id: "dep-ffffffffffffffff", runLimits: null }),
      deployment({ runLimits: { perReplica: 5000, queueDepth: 0 } })]) {
      const { client } = recorder(() => json(answer));
      expect((await failure(limitsOf(client).changeRunLimits(ID, { perReplica: 1, queueDepth: 0 }))).code).toBe("invalid_response");
    }
  });

  it("a refusal keeps the control plane's code and is never retried", async () => {
    for (const [status, code, kind] of [[409, "idempotency_conflict", "conflict"], [409, "deployment_busy", "conflict"], [403, "role_forbidden", "forbidden"],
      [400, "validation", "bad_request"], [500, "internal", "server_error"]] as const) {
      const { calls, client } = recorder(() => json({ code, message: "refused" }, status));
      const error = await failure(limitsOf(client).changeRunLimits(ID, { perReplica: 2, queueDepth: 10 }));
      expect(error.code).toBe(kind);
      expect(error.serverCode).toBe(code);
      expect(calls).toHaveLength(1);
    }
  });
});
