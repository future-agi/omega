import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";
import { DeploymentClient, DeploymentClientError, type DeploymentLogEvent } from "./client.js";
import { ControlPlaneError } from "./control-plane.js";

// Deterministic fixtures only: a fake fetch, and one loopback server for a dropped connection. No network.
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const BASE = "https://cp.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))); });

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>, timeoutMs?: number) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) }) };
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

function sse(chunks: readonly string[], type = "text/event-stream; charset=utf-8"): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(body, { status: 200, headers: { "content-type": type } });
}

function frame(event: string, data: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function collect(events: AsyncIterable<DeploymentLogEvent>): Promise<DeploymentLogEvent[]> {
  const out: DeploymentLogEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const VIEW = {
  id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, urlReach: "network",
  urlNote: null, kind: "project", liveRevision: 3, revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z",
  observe: null, deletion: null
};

function revision(number: number, status: string) {
  return {
    revision: number, status, message: null, changeMessage: `change ${number}`, createdAt: "2026-11-01T00:00:00.000Z",
    bundle: { sha256: "a".repeat(64), contentSha256: "b".repeat(64), size: 10, files: 2 }, build: null,
    env: { SETTING: "plain-setting-value" }, secretRefs: ["SECRET_NAME_ONLY"], studio: true, image: "registry.invalid/project:3", checks: null
  };
}

const OPERATION = { seq: 4, action: "deploy", revision: 3, by: "account-1", startedAt: "2026-11-02T00:00:00.000Z", status: "live", message: null, endedAt: "2026-11-02T00:01:00.000Z" };
const DETAIL = {
  schemaVersion: "omega-workspace-deployments/v1", ...VIEW, operation: OPERATION,
  // Newest first, the order a control plane sends them in.
  revisions: [revision(3, "live"), revision(2, "failed"), revision(1, "superseded")],
  history: [{ seq: 1, at: "2026-11-01T00:00:00.000Z", action: "deploy", revision: 1, previousRevision: null, outcome: "live", by: "account-1" }],
  health: { status: "ok", httpStatus: 200, revision: 3, checkedAt: "2026-11-02T00:00:00.000Z" }
};

describe("DeploymentClient: construction", () => {
  it("refuses a base URL, token or timeout it must not use, without echoing the token", () => {
    expect(() => new DeploymentClient({ baseUrl: "http://cp.example", token: TOKEN })).toThrow("must use https");
    expect(() => new DeploymentClient({ baseUrl: "https://user:pw@cp.example", token: TOKEN })).toThrow("without credentials");
    expect(() => new DeploymentClient({ baseUrl: BASE, token: "" })).toThrow(/token/);
    let caught: unknown;
    try { new DeploymentClient({ baseUrl: BASE, token: "test-token\nInjected: header" }); } catch (error) { caught = error; }
    expect(String((caught as Error).message)).toMatch(/token/);
    expect(String((caught as Error).message)).not.toContain("Injected");
    expect(() => new DeploymentClient({ baseUrl: BASE, token: TOKEN, timeoutMs: 0 })).toThrow(/timeout/i);
    expect(() => new DeploymentClient({ baseUrl: "http://127.0.0.1:4000/omega", token: TOKEN })).not.toThrow();
  });

  it("keeps the token out of the client's own JSON", () => {
    const { client } = recorder(() => json({ deployments: [] }));
    expect(JSON.stringify(client)).not.toContain(TOKEN);
  });
});

describe("DeploymentClient: reads", () => {
  it("lists deployments with a read-only request: bearer token, no Idempotency-Key, no redirects, a deadline", async () => {
    const { calls, client } = recorder(() => json({
      schemaVersion: "omega-workspace-deployments/v1",
      deployments: [VIEW, { ...VIEW, id: "dep-1111111111111111", name: "other", status: "failed", url: null, liveRevision: null, accessToken: "listed-credential" }]
    }));
    const items = await client.list();
    expect(items.map((item) => [item.id, item.name, item.status, item.liveRevision])).toEqual([[ID, "sample", "live", 3], ["dep-1111111111111111", "other", "failed", null]]);
    expect(items[0]).toMatchObject({ revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", urlReach: "network" });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["GET", COLLECTION]);
    expect(header(call, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(call, "accept")).toBe("application/json");
    expect(header(call, "idempotency-key")).toBeNull();
    expect(call.init.redirect).toBe("error");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(call.url).not.toContain(TOKEN);
    expect(JSON.stringify(items)).not.toContain("listed-credential");
  });

  it("finds one deployment by its name, and refuses none, several, or a name that is not one", async () => {
    const { calls, client } = recorder(() => json({ deployments: [VIEW, { ...VIEW, id: "dep-2222222222222222", name: "twin" }, { ...VIEW, id: "dep-3333333333333333", name: "twin" }] }));
    expect((await client.find("sample")).id).toBe(ID);
    expect(await failure(client.find("missing"))).toMatchObject({ code: "not_found" });
    expect(await failure(client.find("twin"))).toMatchObject({ code: "ambiguous" });
    const bad = await failure(client.find("Not A Name"));
    expect(bad.code).toBe("invalid_request");
    expect(calls).toHaveLength(3);
  });

  it("reads one deployment with its revisions and operation, and keeps only typed fields", async () => {
    const { calls, client } = recorder(() => json({ ...DETAIL, accessToken: "detail-credential" }));
    const detail = await client.get(ID);
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([["GET", `${COLLECTION}/${ID}`]]);
    expect(detail).toMatchObject({ id: ID, name: "sample", revision: 3, status: "live", liveRevision: 3, operation: { action: "deploy", revision: 3, status: "live" } });
    expect(detail.revisions.map((item) => [item.revision, item.status, item.live])).toEqual([[3, "live", true], [2, "failed", false], [1, "superseded", false]]);
    expect(detail.revisions[0]).toMatchObject({ changeMessage: "change 3", createdAt: "2026-11-01T00:00:00.000Z", bundle: { sha256: "a".repeat(64), files: 2 } });
    const text = JSON.stringify(detail);
    for (const hidden of ["detail-credential", "plain-setting-value", "SECRET_NAME_ONLY", "account-1", "registry.invalid"]) expect(text).not.toContain(hidden);
  });

  it("lists revisions newest first whatever order the control plane sends them in", async () => {
    for (const order of [[3, 2, 1], [1, 2, 3], [2, 3, 1]]) {
      const { client } = recorder(() => json({ ...DETAIL, revisions: order.map((number) => revision(number, number === 3 ? "live" : "superseded")) }));
      expect((await client.get(ID)).revisions.map((item) => item.revision), JSON.stringify(order)).toEqual([3, 2, 1]);
      expect((await client.revisions(ID)).revisions.map((item) => item.revision), JSON.stringify(order)).toEqual([3, 2, 1]);
    }
  });

  it("reads an unknown revision status or operation action as unknown, not as an error", async () => {
    const { client } = recorder(() => json({ ...DETAIL, operation: { ...OPERATION, action: "promote", status: "paused" }, revisions: [revision(1, "archived")] }));
    const detail = await client.get(ID);
    expect(detail.operation).toMatchObject({ action: "unknown", status: "unknown", revision: 3 });
    expect(detail.revisions[0]).toMatchObject({ revision: 1, status: "unknown" });
  });

  it("refuses an answer for another deployment, or one that is not a deployment, with a fixed message", async () => {
    expect(await failure(recorder(() => json({ ...DETAIL, id: "dep-9999999999999999" })).client.get(ID))).toMatchObject({ code: "invalid_response" });
    const echoed = await failure(recorder(() => json({ ...DETAIL, status: TOKEN })).client.get(ID));
    expect(echoed.code).toBe("invalid_response");
    expect(echoed.message).not.toContain(TOKEN);
    expect(await failure(recorder(() => new Response("<html>not json</html>")).client.get(ID))).toMatchObject({ code: "invalid_response" });
    expect(await failure(recorder(() => json({ deployments: [{ ...VIEW, id: "../escape" }] })).client.list())).toMatchObject({ code: "invalid_response" });
    expect(await failure(recorder(() => json({ ...DETAIL, revisions: "many" })).client.get(ID))).toMatchObject({ code: "invalid_response" });
  });

  it("refuses an id or revision that is not one safe path segment, before any request", async () => {
    const { calls, client } = recorder(() => json(DETAIL));
    for (const id of ["", "../x", "a/b", "dep 1", "%2e%2e", "dep?x=1"]) {
      expect(await failure(client.get(id))).toMatchObject({ code: "invalid_request" });
    }
    expect(await failure(client.rollback(ID, 0, { expectLive: 3 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.rollback(ID, 2, { expectLive: 1.5 }))).toMatchObject({ code: "invalid_request" });
    expect(await failure(client.rollback(ID, 2, { expectLive: 3, idempotencyKey: " padded " }))).toMatchObject({ code: "invalid_request" });
    expect(() => client.logs("../x", { source: "build" })).toThrow(DeploymentClientError);
    expect(() => client.logs(ID, { source: "runtime", tail: -1 })).toThrow(DeploymentClientError);
    expect(calls).toHaveLength(0);
  });

  it("probes a deployment's health", async () => {
    const health = { status: "ok", httpStatus: 200, revision: 3, checkedAt: "2026-11-02T00:00:00.000Z" };
    const { calls, client } = recorder(() => json({ schemaVersion: "omega-workspace-deployments/v1", health, liveRevision: 3 }));
    expect(await client.health(ID)).toEqual({ health, liveRevision: 3 });
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([["GET", `${COLLECTION}/${ID}/health`]]);
    expect(await failure(recorder(() => json({ liveRevision: 3 })).client.health(ID))).toMatchObject({ code: "invalid_response" });
  });

  it("lists revisions from the deployment's detail (the contract has no separate revisions route)", async () => {
    const { calls, client } = recorder(() => json(DETAIL));
    const result = await client.revisions(ID);
    expect(result).toMatchObject({ id: ID, name: "sample", liveRevision: 3 });
    expect(result.revisions.map((item) => item.revision)).toEqual([3, 2, 1]);
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([["GET", `${COLLECTION}/${ID}`]]);
  });
});

describe("DeploymentClient: changes", () => {
  it("rolls back with a fresh Idempotency-Key and the revision the caller saw live as the fence", async () => {
    const accepted = { ...DETAIL, operation: { ...OPERATION, action: "rollback", revision: 2, status: "deploying" } };
    const { calls, client } = recorder(() => json(accepted, 202));
    const after = await client.rollback(ID, 2, { expectLive: 3 });
    expect(after.operation).toMatchObject({ action: "rollback", revision: 2, status: "deploying" });
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["POST", `${COLLECTION}/${ID}/revisions/2/rollback`]);
    expect(header(call, "idempotency-key")).toMatch(/^omega-rollback-[0-9a-f-]{36}$/);
    expect(header(call, "content-type")).toBe("application/json");
    expect(header(call, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(call.init.body))).toEqual({ expectedRevision: 3 });
    expect(call.init.redirect).toBe("error");
    await client.rollback(ID, 2, { expectLive: 3 });
    expect(header(calls[1], "idempotency-key")).not.toBe(header(call, "idempotency-key"));
    await client.rollback(ID, 2, { expectLive: 3, idempotencyKey: "retry-key-1", reason: "bad release" });
    expect(header(calls[2], "idempotency-key")).toBe("retry-key-1");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ expectedRevision: 3, reason: "bad release" });
  });

  it("reports a refused rollback as a typed conflict with the live revision, never with the body's text", async () => {
    const body = {
      schemaVersion: "omega-workspace-deployments/v1",
      error: { code: "revision_conflict", message: `Revision 4 is live; ${TOKEN} at https://user:secret@cp.example/x`, detail: { liveRevision: 4 } }
    };
    const error = await failure(recorder(() => json(body, 409)).client.rollback(ID, 2, { expectLive: 3 }));
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({ code: "conflict", status: 409, serverCode: "revision_conflict", liveRevision: 4 });
    expect(error.message).toContain("HTTP 409, revision_conflict");
    expect(error.message).toContain("revision 4 is live");
    for (const leak of [TOKEN, "user:secret", "Revision 4 is live;"]) {
      expect(error.message).not.toContain(leak);
      expect(JSON.stringify(error)).not.toContain(leak);
    }
  });

  it("says what a fence refusal without a live revision means: nothing is live, or the revision never went live", async () => {
    const body = { error: { code: "revision_conflict", message: "Revision 2 never went live; only a revision that served before can be rolled back to." } };
    const error = await failure(recorder(() => json(body, 409)).client.rollback(ID, 2, { expectLive: 3 }));
    expect(error).toMatchObject({ code: "conflict", serverCode: "revision_conflict", liveRevision: null });
    expect(error.message).toContain("never went live");
    expect(error.message).not.toContain("read the deployment again");
  });

  it("rotates the access token: the new token reaches the callback before the call resolves, and never the result", async () => {
    const issued = "new-access-token-value";
    const { calls, client } = recorder(() => json({ ...DETAIL, accessToken: issued }));
    const events: string[] = [];
    const rotation = await client.rotateToken(ID, { onAccessToken: async (value, id) => { events.push(`token ${value === issued} ${id}`); } });
    events.push("resolved");
    expect(events).toEqual([`token true ${ID}`, "resolved"]);
    expect(rotation.issued).toBe(true);
    expect(rotation.deployment.id).toBe(ID);
    expect(JSON.stringify(rotation)).not.toContain(issued);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["POST", `${COLLECTION}/${ID}/access-token`]);
    expect(header(call, "idempotency-key")).toMatch(/^omega-rotate-token-[0-9a-f-]{36}$/);
    expect(call.init.redirect).toBe("error");
  });

  it("reads a rotation answer without a token (a replay) as not issued, and stops when the callback cannot keep the token", async () => {
    let called = false;
    const replay = await recorder(() => json(DETAIL)).client.rotateToken(ID, { onAccessToken: () => { called = true; } });
    expect(replay.issued).toBe(false);
    expect(called).toBe(false);
    const failing = recorder(() => json({ ...DETAIL, accessToken: "new-access-token-value" }));
    await expect(failing.client.rotateToken(ID, { onAccessToken: () => { throw new Error("disk full"); } })).rejects.toThrow("disk full");
    // The token is handed over even when the rest of the answer is not a deployment this client can read.
    let kept = "";
    const odd = recorder(() => json({ id: ID, status: "future-status", accessToken: "new-access-token-value" }));
    expect(await failure(odd.client.rotateToken(ID, { onAccessToken: (value) => { kept = value; } }))).toMatchObject({ code: "invalid_response" });
    expect(kept).toBe("new-access-token-value");
  });

  it("deletes with an Idempotency-Key and reads the delete operation it started", async () => {
    let key = "";
    const { calls, client } = recorder((_url, init) => {
      key = new Headers(init.headers).get("idempotency-key") ?? "";
      return json({
        schemaVersion: "omega-workspace-deployments/v1", deployment: { id: ID, name: "sample" },
        operation: { id: "del-0123456789abcdef", kind: "delete", status: "deleting", idempotencyKey: key, actor: "account-1", acceptedAt: "2026-11-02T00:00:00.000Z" }
      }, 202);
    });
    const receipt = await client.delete(ID);
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([["DELETE", `${COLLECTION}/${ID}`]]);
    expect(key).toMatch(/^omega-delete-[0-9a-f-]{36}$/);
    expect(receipt).toEqual({ deployment: { id: ID, name: "sample" }, operation: { id: "del-0123456789abcdef", kind: "delete", status: "deleting", idempotencyKey: key }, deleted: null });
    expect(JSON.stringify(receipt)).not.toContain("account-1");
    const mismatched = recorder(() => json({ deployment: { id: ID, name: "sample" }, operation: { id: "del-0123456789abcdef", kind: "delete", status: "deleting", idempotencyKey: "another-key" } }, 202));
    expect(await failure(mismatched.client.delete(ID))).toMatchObject({ code: "invalid_response" });
  });

  it("creates through the existing omega-deploy/1 upload, with its derived Idempotency-Key", async () => {
    const { calls, client } = recorder((_url, init) => json({
      id: ID, name: "serve-fixture", revision: 1, status: init.method === "POST" ? "building" : "live", url: null, studioUrl: null, message: null
    }, init.method === "POST" ? 202 : 200));
    const view = await client.create({ name: "serve-fixture", bundle: bundleProject(FIXTURE), pollMs: 1 });
    expect(view.status).toBe("live");
    expect([calls[0]!.init.method, calls[0]!.url]).toEqual(["POST", COLLECTION]);
    expect(header(calls[0], "idempotency-key")).toMatch(/^omega-deploy-[0-9a-f]{40}$/);
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls.slice(1).every((call) => call.init.method === "GET" && call.url === `${COLLECTION}/${ID}`)).toBe(true);
    for (const call of calls) {
      expect(call.init.redirect).toBe("error");
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("bounds create's upload by the client's timeout", async () => {
    const hanging = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => { reject(new Error("aborted")); });
    });
    const client = new DeploymentClient({ baseUrl: BASE, token: TOKEN, timeoutMs: 20, fetch: hanging });
    const caught = await client.create({ name: "serve-fixture", bundle: bundleProject(FIXTURE) }).then(() => undefined, (error: unknown) => error);
    expect(caught).toBeInstanceOf(ControlPlaneError);
    expect((caught as Error).message).toContain("did not answer the deploy request");
    expect((caught as Error).message).not.toContain(TOKEN);
  });
});

describe("DeploymentClient: refusals and transport", () => {
  it.each([
    [400, "bad_request"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"],
    [500, "server_error"], [503, "unavailable"], [418, "refused"]
  ] as const)("reads HTTP %i as %s, with the status and never the body", async (status, code) => {
    const error = await failure(recorder(() => json({ error: { code: "some_code", message: `echo ${TOKEN}` } }, status, status === 429 ? { "retry-after": "7" } : {})).client.list());
    expect(error).toMatchObject({ code, status, serverCode: "some_code" });
    expect(error.message).toContain(`HTTP ${status}`);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("echo");
    if (status === 429) expect(error.retryAfterSeconds).toBe(7);
  });

  it("drops a server error code that is not a plain identifier, or that carries the token", async () => {
    expect(await failure(recorder(() => json({ code: "Bad Code <script>" }, 400)).client.list())).toMatchObject({ code: "bad_request", serverCode: null });
    const tokenCode = new DeploymentClient({ baseUrl: BASE, token: "plain_token_value", fetch: async () => json({ code: "code_plain_token_value" }, 400) });
    const error = await failure(tokenCode.list());
    expect(error.serverCode).toBeNull();
    expect(error.message).not.toContain("plain_token_value");
  });

  it("names the origin that did not answer, never the token", async () => {
    const error = await failure(recorder(() => { throw new TypeError(`connect failed; Authorization: Bearer ${TOKEN}`); }).client.list());
    expect(error.code).toBe("network");
    expect(error.message).toContain("https://cp.example");
    expect(error.message).not.toContain(TOKEN);
  });

  it("times out a request that does not answer", async () => {
    const hanging = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => { reject(new Error("aborted")); });
    });
    const client = new DeploymentClient({ baseUrl: BASE, token: TOKEN, timeoutMs: 20, fetch: hanging });
    const error = await failure(client.list());
    expect(error.code).toBe("timeout");
    expect(error.timedOut).toBe(true);
  });

  it("bounds the size of an answer", async () => {
    expect(await failure(recorder(() => new Response("x".repeat(1_048_577))).client.list())).toMatchObject({ code: "invalid_response" });
  });
});

describe("DeploymentClient: logs", () => {
  it("reads a runtime log without following: one request, comments skipped, ending on the end event", async () => {
    const { calls, client } = recorder(() => sse([
      ": open\n\n",
      frame("log", { at: "t1", line: "one", source: "runtime", revision: 3 }),
      ": keep-alive\n\n",
      frame("log", { at: "t2", line: "two", source: "runtime", revision: 3 }),
      frame("end", { reason: "complete" })
    ]));
    expect(await collect(client.logs(ID, { source: "runtime" }))).toEqual([
      { kind: "line", seq: null, at: "t1", line: "one", source: "runtime", revision: 3 },
      { kind: "line", seq: null, at: "t2", line: "two", source: "runtime", revision: 3 },
      { kind: "end", reason: "complete" }
    ]);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe(`/omega/workspace/deployments/${ID}/logs`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ source: "runtime", follow: "false" });
    expect(header(calls[0], "accept")).toBe("text/event-stream");
    expect(header(calls[0], "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(calls[0]!.init.redirect).toBe("error");
  });

  it("parses CRLF framing, frames split across chunks and multi-line data", async () => {
    const { client } = recorder(() => sse([
      "id: 1\r\nevent: log\r\ndata: {\"seq\":1,\"at\":\"t\",",
      "\"line\":\"a\",\"source\":\"build\"}\r",
      "\n\r\nid: 2\nevent: log\ndata: {\"seq\":2,\"at\":\"t\",\ndata: \"line\":\"b\",\"source\":\"build\"}\n\n",
      "event: end\ndata: {\"reason\":\"complete\"}\n\n"
    ]));
    const events = await collect(client.logs(ID, { source: "build", revision: 1 }));
    expect(events.map((event) => event.kind === "line" ? [event.seq, event.line] : [event.reason])).toEqual([[1, "a"], [2, "b"], ["complete"]]);
  });

  it("asks for a revision's build log, and resumes it after the last event id when following", async () => {
    let count = 0;
    const { calls, client } = recorder(() => count++ === 0
      ? sse([frame("log", { seq: 1, at: "t", line: "a", source: "build" }, 1), frame("log", { seq: 2, at: "t", line: "b", source: "build" }, 2)])
      : sse([frame("log", { seq: 3, at: "t", line: "c", source: "build" }, 3), frame("end", { reason: "revision log closed" })]));
    const events = await collect(client.logs(ID, { source: "build", revision: 3, follow: true, reconnectDelayMs: 1 }));
    expect(events.map((event) => event.kind === "line" ? event.line : event.reason)).toEqual(["a", "b", "c", "revision log closed"]);
    expect(calls).toHaveLength(2);
    expect(header(calls[0], "last-event-id")).toBeNull();
    expect(header(calls[1], "last-event-id")).toBe("2");
    for (const call of calls) expect(Object.fromEntries(new URL(call.url).searchParams)).toEqual({ source: "build", revision: "3" });
  });

  it("starts a build log after a given sequence number", async () => {
    const { calls, client } = recorder(() => sse([frame("end", { reason: "complete" })]));
    await collect(client.logs(ID, { source: "build", after: 5 }));
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toEqual({ source: "build", after: "5" });
  });

  it("follows a runtime log and reconnects with no earlier lines, so nothing repeats", async () => {
    let count = 0;
    const { calls, client } = recorder(() => count++ === 0
      ? sse([frame("log", { at: "t", line: "first", source: "runtime", revision: 3 })])
      : sse([frame("log", { at: "t", line: "second", source: "runtime", revision: 3 }), frame("end", { reason: "container stopped" })]));
    const events = await collect(client.logs(ID, { source: "runtime", follow: true, tail: 50, reconnectDelayMs: 1 }));
    expect(events.map((event) => event.kind === "line" ? event.line : event.reason)).toEqual(["first", "second", "container stopped"]);
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toEqual({ source: "runtime", follow: "true", tail: "50" });
    expect(Object.fromEntries(new URL(calls[1]!.url).searchParams)).toEqual({ source: "runtime", follow: "true", tail: "0" });
  });

  it.each([429, 502, 503, 504])("waits out a %i on a followed reconnect and resumes the log", async (status) => {
    let count = 0;
    const { calls, client } = recorder(() => {
      count += 1;
      if (count === 1) return sse([frame("log", { seq: 1, at: "t", line: "a", source: "build" }, 1)]);
      if (count === 2) return json({ error: { code: "rate_limited" } }, status, { "retry-after": "0" });
      return sse([frame("log", { seq: 2, at: "t", line: "b", source: "build" }, 2), frame("end", { reason: "revision log closed" })]);
    });
    const events = await collect(client.logs(ID, { source: "build", revision: 3, follow: true, reconnectDelayMs: 1 }));
    expect(events.map((event) => event.kind === "line" ? event.line : event.reason)).toEqual(["a", "b", "revision log closed"]);
    expect(calls).toHaveLength(3);
    expect(header(calls[1], "last-event-id")).toBe("1");
    expect(header(calls[2], "last-event-id")).toBe("1");
  });

  it("counts refused reconnects against the budget, and ends with the refusal once it is spent", async () => {
    let count = 0;
    const { calls, client } = recorder(() => count++ === 0
      ? sse([frame("log", { at: "t", line: "a", source: "runtime" })])
      : json({ error: { code: "rate_limited" } }, 429, { "retry-after": "0" }));
    const error = await failure(collect(client.logs(ID, { source: "runtime", follow: true, maxReconnects: 2, reconnectDelayMs: 1 })));
    expect(error).toMatchObject({ code: "rate_limited", status: 429 });
    expect(calls).toHaveLength(3);
  });

  it("ends a followed log at once on a refusal that waiting cannot fix, or on a refused first request", async () => {
    for (const status of [400, 401, 403, 404]) {
      let count = 0;
      const { calls, client } = recorder(() => count++ === 0 ? sse([frame("log", { at: "t", line: "a", source: "runtime" })]) : json({}, status));
      expect((await failure(collect(client.logs(ID, { source: "runtime", follow: true, reconnectDelayMs: 1 })))).status, String(status)).toBe(status);
      expect(calls, String(status)).toHaveLength(2);
    }
    const first = recorder(() => json({ error: { code: "deployments_unavailable" } }, 503));
    expect(await failure(collect(first.client.logs(ID, { source: "runtime", follow: true, reconnectDelayMs: 1 })))).toMatchObject({ code: "unavailable" });
    expect(first.calls).toHaveLength(1);
  });

  it("stops after the reconnect limit when the stream keeps closing without lines", async () => {
    const { calls, client } = recorder(() => sse([": open\n\n"]));
    const error = await failure(collect(client.logs(ID, { source: "runtime", follow: true, maxReconnects: 2, reconnectDelayMs: 1 })));
    expect(error.code).toBe("stream_closed");
    expect(calls).toHaveLength(3);
  });

  it("reports a stream that closes before its end event when not following, without reconnecting", async () => {
    const { calls, client } = recorder(() => sse([frame("log", { at: "t", line: "only", source: "runtime" })]));
    const seen: DeploymentLogEvent[] = [];
    const error = await failure((async () => { for await (const event of client.logs(ID, { source: "runtime" })) seen.push(event); })());
    expect(error.code).toBe("stream_closed");
    expect(seen).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("refuses an answer that is not an event stream, a malformed event and an oversized one", async () => {
    expect(await failure(collect(recorder(() => json({ lines: [] })).client.logs(ID, { source: "build" })))).toMatchObject({ code: "invalid_response" });
    expect(await failure(collect(recorder(() => json({ error: { code: "not_found" } }, 404)).client.logs(ID, { source: "build" })))).toMatchObject({ code: "not_found" });
    expect(await failure(collect(recorder(() => sse(["event: log\ndata: {not json}\n\n"])).client.logs(ID, { source: "build" })))).toMatchObject({ code: "invalid_response" });
    expect(await failure(collect(recorder(() => sse([frame("log", { at: "t", line: 7, source: "build" })])).client.logs(ID, { source: "build" })))).toMatchObject({ code: "invalid_response" });
    expect(await failure(collect(recorder(() => sse([`event: log\ndata: ${"x".repeat(1_048_600)}\n\n`])).client.logs(ID, { source: "build", follow: true })))).toMatchObject({ code: "invalid_response" });
  });

  it("ends quietly when the caller aborts", async () => {
    const controller = new AbortController();
    const client = new DeploymentClient({
      baseUrl: BASE, token: TOKEN, fetch: async (_url, init) => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(encoder.encode(frame("log", { at: "t", line: "one", source: "runtime" })));
            init.signal?.addEventListener("abort", () => { stream.error(new Error("aborted")); });
          }
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
    });
    const seen: DeploymentLogEvent[] = [];
    for await (const event of client.logs(ID, { source: "runtime", follow: true, signal: controller.signal, reconnectDelayMs: 1 })) {
      seen.push(event);
      controller.abort();
    }
    expect(seen).toHaveLength(1);
  });

  it("reconnects after the connection drops mid-stream (loopback server)", async () => {
    const seen: { readonly url: string; readonly lastEventId: string | undefined }[] = [];
    let count = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const lastEventId = req.headers["last-event-id"];
      seen.push({ url: req.url ?? "", lastEventId: typeof lastEventId === "string" ? lastEventId : undefined });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (count++ === 0) {
        res.write(frame("log", { seq: 7, at: "t", line: "before the drop", source: "build" }, 7));
        setTimeout(() => { res.destroy(); }, 20);
      } else res.end(frame("end", { reason: "revision log closed" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const client = new DeploymentClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/omega`, token: TOKEN });
    const events = await collect(client.logs(ID, { source: "build", revision: 2, follow: true, reconnectDelayMs: 1 }));
    expect(events.map((event) => event.kind === "line" ? event.line : event.reason)).toEqual(["before the drop", "revision log closed"]);
    expect(seen.map((item) => item.lastEventId)).toEqual([undefined, "7"]);
    expect(seen.every((item) => item.url === `/omega/workspace/deployments/${ID}/logs?source=build&revision=2`)).toBe(true);
  });
});
