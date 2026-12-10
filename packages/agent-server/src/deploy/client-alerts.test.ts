import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch answering the EE alert routes (customer-openapi.v1.json,
// listWorkspaceDeploymentAlerts, createWorkspaceDeploymentAlert, deleteWorkspaceDeploymentAlert,
// listWorkspaceDeploymentAlertNotificationTargets). No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const ALERTS = `${BASE}/workspace/deployments/${ID}/alerts`;
const VERSION = "omega-workspace-deployments/v1";
const ALERT_ID = "alert-01234567-89ab-cdef-0123-456789abcdef";
const SUBSCRIPTION = "sub_ops.pager:main";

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

/** The alert client methods, typed loosely so these tests load before the methods exist. */
type AlertClient = {
  alerts(id: string): Promise<unknown>;
  createAlert(id: string, rule: unknown, options?: unknown): Promise<unknown>;
  deleteAlert(id: string, alertId: string): Promise<unknown>;
  alertNotificationTargets(id: string): Promise<unknown>;
};
function alertsOf(client: DeploymentClient): AlertClient {
  return client as unknown as AlertClient;
}

function rule(overrides: Record<string, unknown> = {}) {
  return {
    id: ALERT_ID, metric: "error_rate", threshold: 0.05, windowMinutes: 15, minCalls: 20, notificationSubscriptionId: SUBSCRIPTION,
    state: "firing", since: "2026-11-16T10:00:00.000Z", value: 0.125, ...overrides
  };
}

describe("DeploymentClient: alerts", () => {
  it("alerts reads GET {id}/alerts once, with the bearer and no Idempotency-Key, and keeps only the typed fields", async () => {
    const { calls, client } = recorder(() => json({
      schemaVersion: VERSION, request_id: "req-1", receipt: { any: true },
      alerts: [
        { ...rule(), futureField: "ignored" },
        rule({ id: "alert-11111111-2222-3333-4444-555555555555", metric: "p95_ms", threshold: 800, windowMinutes: 5, minCalls: 1,
          notificationSubscriptionId: undefined, state: "insufficient_data", value: null }),
        rule({ id: "alert-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", metric: "restarts", threshold: 3, windowMinutes: 60, state: "ok", value: 0 })
      ]
    }));
    const alerts = await alertsOf(client).alerts(ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ALERTS);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(alerts).toEqual([
      { id: ALERT_ID, metric: "error_rate", threshold: 0.05, windowMinutes: 15, minCalls: 20, notificationSubscriptionId: SUBSCRIPTION,
        state: "firing", since: "2026-11-16T10:00:00.000Z", value: 0.125 },
      { id: "alert-11111111-2222-3333-4444-555555555555", metric: "p95_ms", threshold: 800, windowMinutes: 5, minCalls: 1,
        notificationSubscriptionId: null, state: "insufficient_data", since: "2026-11-16T10:00:00.000Z", value: null },
      { id: "alert-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", metric: "restarts", threshold: 3, windowMinutes: 60, minCalls: 20,
        notificationSubscriptionId: SUBSCRIPTION, state: "ok", since: "2026-11-16T10:00:00.000Z", value: 0 }
    ]);
  });

  it("alerts refuses a missing required field, a wrong schema version or a value outside the contract as an invalid response", async () => {
    const answers: unknown[] = [
      { alerts: [rule()] },
      { schemaVersion: "omega-workspace-deployments/v2", alerts: [rule()] },
      { schemaVersion: VERSION },
      { schemaVersion: VERSION, alerts: {} },
      { schemaVersion: VERSION, alerts: [{ ...rule(), state: undefined }] },
      { schemaVersion: VERSION, alerts: [{ ...rule(), since: undefined }] },
      { schemaVersion: VERSION, alerts: [{ ...rule(), value: undefined }] },
      { schemaVersion: VERSION, alerts: [{ ...rule(), minCalls: undefined }] },
      { schemaVersion: VERSION, alerts: [rule({ id: "alert-1" })] },
      { schemaVersion: VERSION, alerts: [rule({ metric: "cpu" })] },
      { schemaVersion: VERSION, alerts: [rule({ threshold: 1.5 })] },
      { schemaVersion: VERSION, alerts: [rule({ threshold: 0 })] },
      { schemaVersion: VERSION, alerts: [rule({ metric: "p95_ms", threshold: 12.5 })] },
      { schemaVersion: VERSION, alerts: [rule({ metric: "p95_ms", threshold: 600001 })] },
      { schemaVersion: VERSION, alerts: [rule({ windowMinutes: 10 })] },
      { schemaVersion: VERSION, alerts: [rule({ minCalls: 0 })] },
      { schemaVersion: VERSION, alerts: [rule({ state: "paused" })] },
      { schemaVersion: VERSION, alerts: [rule({ value: -1 })] },
      { schemaVersion: VERSION, alerts: [rule({ notificationSubscriptionId: "bad subscription" })] },
      { schemaVersion: VERSION, alerts: Array.from({ length: 11 }, () => rule()) },
      [rule()]
    ];
    for (const answer of answers) {
      const { client } = recorder(() => json(answer));
      const error = await failure(alertsOf(client).alerts(ID));
      expect(error.code, JSON.stringify(answer)).toBe("invalid_response");
      expect(error.message).toContain("invalid");
    }
  });

  it("alerts refuses an unsafe deployment id before any request", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: VERSION, alerts: [] }));
    expect((await failure(alertsOf(client).alerts("../other"))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("createAlert sends ONE POST of the rule with a fresh Idempotency-Key and returns the created rule, created on a 201, and the key", async () => {
    const created = { schemaVersion: VERSION, id: ALERT_ID, metric: "p95_ms", threshold: 800, windowMinutes: 5, minCalls: 20 };
    const { calls, client } = recorder(() => json(created, 201));
    const first = await alertsOf(client).createAlert(ID, { metric: "p95_ms", threshold: 800, windowMinutes: 5 });
    await alertsOf(client).createAlert(ID, { metric: "p95_ms", threshold: 800, windowMinutes: 5 });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(ALERTS);
    expect(calls[0]!.init.method).toBe("POST");
    expect(header(calls[0], "content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ metric: "p95_ms", threshold: 800, windowMinutes: 5 });
    const key = header(calls[0], "idempotency-key");
    expect(key).toMatch(/^omega-alert-create-[0-9a-f-]{36}$/);
    expect(header(calls[1], "idempotency-key")).not.toBe(key);
    expect(first).toEqual({
      alert: { id: ALERT_ID, metric: "p95_ms", threshold: 800, windowMinutes: 5, minCalls: 20, notificationSubscriptionId: null }, created: true, idempotencyKey: key
    });
  });

  it("createAlert sends minCalls and the subscription only when given, and the caller's own key to retry; a 200 replay is not created", async () => {
    const created = { schemaVersion: VERSION, id: ALERT_ID, metric: "error_rate", threshold: 0.1, windowMinutes: 60, minCalls: 50, notificationSubscriptionId: SUBSCRIPTION };
    const { calls, client } = recorder(() => json(created, 200));
    const result = await alertsOf(client).createAlert(ID, { metric: "error_rate", threshold: 0.1, windowMinutes: 60, minCalls: 50, notificationSubscriptionId: SUBSCRIPTION },
      { idempotencyKey: "retry-this-alert-1" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ metric: "error_rate", threshold: 0.1, windowMinutes: 60, minCalls: 50, notificationSubscriptionId: SUBSCRIPTION });
    expect(header(calls[0], "idempotency-key")).toBe("retry-this-alert-1");
    // The contract answers an Idempotency-Key replay with 200 and the originally accepted rule, even after its deletion.
    expect(result).toEqual({
      alert: { id: ALERT_ID, metric: "error_rate", threshold: 0.1, windowMinutes: 60, minCalls: 50, notificationSubscriptionId: SUBSCRIPTION },
      created: false, idempotencyKey: "retry-this-alert-1"
    });
  });

  it("createAlert validates every field against the contract before any request", async () => {
    const rules: unknown[] = [
      { metric: "cpu", threshold: 1, windowMinutes: 5 },
      { metric: "error_rate", threshold: 0, windowMinutes: 5 },
      { metric: "error_rate", threshold: 1.01, windowMinutes: 5 },
      { metric: "error_rate", threshold: Number.NaN, windowMinutes: 5 },
      { metric: "p95_ms", threshold: 0.5, windowMinutes: 5 },
      { metric: "p95_ms", threshold: 600001, windowMinutes: 5 },
      { metric: "restarts", threshold: 0, windowMinutes: 5 },
      { metric: "restarts", threshold: 2 ** 53, windowMinutes: 5 },
      { metric: "restarts", threshold: 1, windowMinutes: 10 },
      { metric: "restarts", threshold: 1, windowMinutes: 5, minCalls: 0 },
      { metric: "restarts", threshold: 1, windowMinutes: 5, minCalls: 100001 },
      { metric: "restarts", threshold: 1, windowMinutes: 5, notificationSubscriptionId: "-leading-dash" },
      { metric: "restarts", threshold: 1, windowMinutes: 5, notificationSubscriptionId: `s${"x".repeat(256)}` },
      { metric: "restarts", windowMinutes: 5 },
      { threshold: 1, windowMinutes: 5 }
    ];
    const { calls, client } = recorder(() => json({}));
    for (const candidate of rules) {
      expect((await failure(alertsOf(client).createAlert(ID, candidate))).code, JSON.stringify(candidate)).toBe("invalid_request");
    }
    expect((await failure(alertsOf(client).createAlert(ID, { metric: "restarts", threshold: 1, windowMinutes: 5 }, { idempotencyKey: " padded " }))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("createAlert refuses an answer without the created rule's required fields", async () => {
    for (const answer of [
      { id: ALERT_ID, metric: "restarts", threshold: 2, windowMinutes: 5, minCalls: 20 },
      { schemaVersion: VERSION, metric: "restarts", threshold: 2, windowMinutes: 5, minCalls: 20 },
      { schemaVersion: VERSION, id: ALERT_ID, metric: "restarts", threshold: 2, windowMinutes: 5 },
      { schemaVersion: VERSION, id: ALERT_ID, metric: "restarts", threshold: 2.5, windowMinutes: 5, minCalls: 20 }
    ]) {
      const { client } = recorder(() => json(answer, 201));
      expect((await failure(alertsOf(client).createAlert(ID, { metric: "restarts", threshold: 2, windowMinutes: 5 }))).code).toBe("invalid_response");
    }
  });

  it("createAlert reports a refusal's server code and is never retried", async () => {
    const { calls, client } = recorder(() => json({ error: { code: "limit_reached", message: "ten rules" } }, 409));
    const error = await failure(alertsOf(client).createAlert(ID, { metric: "restarts", threshold: 2, windowMinutes: 5 }));
    expect(error.code).toBe("conflict");
    expect(error.serverCode).toBe("limit_reached");
    expect(calls).toHaveLength(1);
    const unavailable = recorder(() => json({ error: { code: "deployments_unavailable" } }, 503));
    expect((await failure(alertsOf(unavailable.client).createAlert(ID, { metric: "restarts", threshold: 2, windowMinutes: 5 }))).code).toBe("unavailable");
    expect(unavailable.calls).toHaveLength(1);
  });

  it("deleteAlert sends ONE DELETE of {id}/alerts/{alertId} without a key and returns the deleted id", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: VERSION, deleted: ALERT_ID }));
    expect(await alertsOf(client).deleteAlert(ID, ALERT_ID)).toBe(ALERT_ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ALERTS}/${ALERT_ID}`);
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(header(calls[0], "idempotency-key")).toBeNull();
  });

  it("deleteAlert refuses an alert id outside the contract before any request, and an answer naming another alert", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: VERSION, deleted: "alert-ffffffff-ffff-ffff-ffff-ffffffffffff" }));
    for (const alertId of ["alert-1", "../alerts", `${ALERT_ID}/x`, ALERT_ID.toUpperCase()]) {
      expect((await failure(alertsOf(client).deleteAlert(ID, alertId))).code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
    expect((await failure(alertsOf(client).deleteAlert(ID, ALERT_ID))).code).toBe("invalid_response");
    const missing = recorder(() => json({ deleted: ALERT_ID }));
    expect((await failure(alertsOf(missing.client).deleteAlert(ID, ALERT_ID))).code).toBe("invalid_response");
  });

  it("deleteAlert reports a missing alert as not_found", async () => {
    const { calls, client } = recorder(() => json({ error: { code: "not_found" } }, 404));
    expect((await failure(alertsOf(client).deleteAlert(ID, ALERT_ID))).code).toBe("not_found");
    expect(calls).toHaveLength(1);
  });

  it("alertNotificationTargets reads GET {id}/alerts/notification-targets and keeps only id, name and channel", async () => {
    const { calls, client } = recorder(() => json({ schemaVersion: VERSION, targets: [
      { id: SUBSCRIPTION, name: "Ops pager", channel: "slack", secret: "never-kept", url: "https://hooks.example/abc" },
      { id: "sub-2", name: "", channel: "webhook" }
    ] }));
    expect(await alertsOf(client).alertNotificationTargets(ID)).toEqual([
      { id: SUBSCRIPTION, name: "Ops pager", channel: "slack" },
      { id: "sub-2", name: "", channel: "webhook" }
    ]);
    // The contract's target id is a string of at most 256 characters, with no minimum length.
    const empty = recorder(() => json({ schemaVersion: VERSION, targets: [{ id: "", name: "Unnamed", channel: "slack" }] }));
    expect(await alertsOf(empty.client).alertNotificationTargets(ID)).toEqual([{ id: "", name: "Unnamed", channel: "slack" }]);
    expect(calls[0]!.url).toBe(`${ALERTS}/notification-targets`);
    expect(calls[0]!.init.method).toBe("GET");
    expect(header(calls[0], "idempotency-key")).toBeNull();
  });

  it("alertNotificationTargets refuses a target without its required fields or a page over the contract's bound", async () => {
    for (const answer of [
      { targets: [] },
      { schemaVersion: VERSION },
      { schemaVersion: VERSION, targets: [{ id: "sub-1", name: "x" }] },
      { schemaVersion: VERSION, targets: [{ id: "sub-1", channel: "slack" }] },
      { schemaVersion: VERSION, targets: [{ id: 7, name: "x", channel: "slack" }] },
      { schemaVersion: VERSION, targets: [{ id: "x".repeat(257), name: "x", channel: "slack" }] },
      { schemaVersion: VERSION, targets: Array.from({ length: 101 }, (_, index) => ({ id: `sub-${index}`, name: "x", channel: "slack" })) }
    ]) {
      const { client } = recorder(() => json(answer));
      expect((await failure(alertsOf(client).alertNotificationTargets(ID))).code, JSON.stringify(answer)).toBe("invalid_response");
    }
  });

  it("an inherited field never answers for a missing one", async () => {
    const prototype = Object.prototype as Record<string, unknown>;
    prototype.schemaVersion = VERSION;
    prototype.state = "ok";
    try {
      // The answer has its own valid schemaVersion, so only the missing own state (inherited "ok") can refuse it.
      const { client } = recorder(() => json({ schemaVersion: VERSION, alerts: [{ ...rule(), state: undefined }] }));
      expect((await failure(alertsOf(client).alerts(ID))).code).toBe("invalid_response");
      const complete = recorder(() => json({ schemaVersion: VERSION, alerts: [rule()] }));
      expect(await alertsOf(complete.client).alerts(ID)).toHaveLength(1);
      // An inherited schemaVersion never answers for a missing own one either.
      const unversioned = recorder(() => json({ alerts: [rule()] }));
      expect((await failure(alertsOf(unversioned.client).alerts(ID))).code).toBe("invalid_response");
    } finally {
      delete prototype.schemaVersion;
      delete prototype.state;
    }
  });
});
