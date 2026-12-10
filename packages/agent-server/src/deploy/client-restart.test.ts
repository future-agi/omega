import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// Deterministic fixtures only: a fake fetch that records each request. No network.
// restartWorkspaceDeployment and redeployWorkspaceDeployment (hosted control-plane OpenAPI contract): POST, 202, a deployment
// view; both fenced by expectedRevision, and the policy rows require a durable Idempotency-Key on every call.
const BASE = "https://cp.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 202): Response {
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

const VIEW = {
  schemaVersion: "omega-workspace-deployments/v1", id: ID, name: "sample", revision: 3, status: "deploying", url: "https://served.example",
  studioUrl: null, message: null, urlReach: "network", urlNote: null, kind: "project", liveRevision: 3, revisionCount: 3,
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", observe: null, deletion: null, history: [],
  revisions: [{ revision: 3, status: "live" }, { revision: 2, status: "superseded" }]
};
const RESTARTING = { ...VIEW, operation: { seq: 5, action: "restart", revision: 3, by: "account-1", startedAt: "2026-11-02T00:00:00.000Z", status: "deploying", message: null } };

describe("DeploymentClient: restart", () => {
  it("restarts the live revision with one POST: a fresh Idempotency-Key, the fence, no redirects, and reads the 202 answer", async () => {
    const { calls, client } = recorder(() => json(RESTARTING));
    const after = await client.restart(ID, { expectLive: 3 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["POST", `${COLLECTION}/${ID}/restart`]);
    expect(header(call, "idempotency-key")).toMatch(/^omega-restart-[0-9a-f-]{36}$/);
    expect(header(call, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(call, "content-type")).toBe("application/json");
    expect(call.init.redirect).toBe("error");
    expect(JSON.parse(String(call.init.body))).toEqual({ expectedRevision: 3 });
    expect(after).toMatchObject({ id: ID, status: "deploying", liveRevision: 3 });
    expect(after.operation).toMatchObject({ action: "restart", revision: 3, status: "deploying" });
  });

  it("sends a new key on each call, or the caller's own to retry the same restart", async () => {
    const { calls, client } = recorder(() => json(RESTARTING));
    await client.restart(ID, { expectLive: 3 });
    await client.restart(ID, { expectLive: 3 });
    await client.restart(ID, { expectLive: 3, idempotencyKey: "retry-restart-1" });
    expect(header(calls[0], "idempotency-key")).not.toBe(header(calls[1], "idempotency-key"));
    expect(header(calls[2], "idempotency-key")).toBe("retry-restart-1");
  });

  it("refuses a missing or fractional fence, a bad key or an unsafe id before any request", async () => {
    const { calls, client } = recorder(() => json(RESTARTING));
    expect(await failure(client.restart(ID, { expectLive: 0 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.restart(ID, { expectLive: 1.5 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.restart(ID, {} as { expectLive: number }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.restart(ID, { expectLive: 3, idempotencyKey: " padded " }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.restart("../other", { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("reports a refused restart as a typed error, once, never with the body's text", async () => {
    const conflict = recorder(() => json({ error: { code: "revision_conflict", message: `secret body ${TOKEN}`, detail: { liveRevision: 4 } } }, 409));
    const error = await failure(conflict.client.restart(ID, { expectLive: 3 }));
    expect(error).toMatchObject({ code: "conflict", status: 409, serverCode: "revision_conflict", liveRevision: 4 });
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("secret body");
    expect(conflict.calls).toHaveLength(1);
    const forbidden = recorder(() => json({ error: { code: "role_forbidden", message: "no" } }, 403));
    expect(await failure(forbidden.client.restart(ID, { expectLive: 3 }))).toMatchObject({ code: "forbidden", status: 403, serverCode: "role_forbidden" });
    const busy = recorder(() => json({ error: { code: "relay_unavailable", message: "relay" } }, 503));
    expect(await failure(busy.client.restart(ID, { expectLive: 3 }))).toMatchObject({ code: "unavailable", status: 503, serverCode: "relay_unavailable" });
    expect(busy.calls).toHaveLength(1);
  });

  it("explains a reused Idempotency-Key on restart without domain wording, and without advising a blind retry", async () => {
    const reused = recorder(() => json({ error: { code: "idempotency_conflict", message: "conflict" } }, 409));
    const error = await failure(reused.client.restart(ID, { expectLive: 3, idempotencyKey: "reused-key" }));
    expect(error).toMatchObject({ code: "conflict", status: 409, serverCode: "idempotency_conflict" });
    expect(error.message).not.toMatch(/hostname/i);
    expect(error.message).toMatch(/already used for a different request/);
    expect(error.message).toMatch(/may already be applied/);
    expect(reused.calls).toHaveLength(1);
  });

  it("refuses an answer for another deployment", async () => {
    const { client } = recorder(() => json({ ...RESTARTING, id: "dep-fedcba9876543210" }));
    expect(await failure(client.restart(ID, { expectLive: 3 }))).toMatchObject({ code: "invalid_response" });
  });
});

describe("DeploymentClient: redeploy", () => {
  it("redeploys a revision with one POST: the revision to serve, the fence and a fresh Idempotency-Key", async () => {
    const { calls, client } = recorder(() => json(RESTARTING));
    const after = await client.redeploy(ID, { revision: 3, expectLive: 3 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["POST", `${COLLECTION}/${ID}/redeploy`]);
    expect(header(call, "idempotency-key")).toMatch(/^omega-redeploy-[0-9a-f-]{36}$/);
    expect(call.init.redirect).toBe("error");
    expect(JSON.parse(String(call.init.body))).toEqual({ revisionId: 3, expectedRevision: 3 });
    expect(after).toMatchObject({ id: ID, status: "deploying" });
  });

  it("sends an older revision as it is (the control plane treats it as a rollback), and the caller's key", async () => {
    const { calls, client } = recorder(() => json({ ...VIEW, operation: { ...RESTARTING.operation, action: "rollback", revision: 2 } }));
    const after = await client.redeploy(ID, { revision: 2, expectLive: 3, idempotencyKey: "retry-redeploy-1" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ revisionId: 2, expectedRevision: 3 });
    expect(header(calls[0], "idempotency-key")).toBe("retry-redeploy-1");
    expect(after.operation).toMatchObject({ action: "rollback", revision: 2 });
  });

  it("refuses a revision or fence that is not a whole number from 1, before any request", async () => {
    const { calls, client } = recorder(() => json(RESTARTING));
    expect(await failure(client.redeploy(ID, { revision: 0, expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.redeploy(ID, { revision: 2.5, expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.redeploy(ID, { expectLive: 3 } as { revision: number; expectLive: number }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.redeploy(ID, { revision: 2, expectLive: -1 }))).toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("reports a refused redeploy as a typed not_found, once", async () => {
    const { calls, client } = recorder(() => json({ error: { code: "not_found", message: "Unknown deployment or revision" } }, 404));
    expect(await failure(client.redeploy(ID, { revision: 9, expectLive: 3 }))).toMatchObject({ code: "not_found", status: 404 });
    expect(calls).toHaveLength(1);
  });
});
