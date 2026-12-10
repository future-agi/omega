import { createHash, createPublicKey } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { cardSigningKey, publicJwk, verifyCard } from "./a2a-card.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const state = { draining: false, runStatus: 200, run: { id: "r1", entryId: "greet", threadId: "t1" as string | null,
    status: "succeeded", output: "Hello, Ada" as unknown, updatedAt: "2026-11-16T00:00:01Z" } };
  const entry = { id: "greet", label: "Greet", description: "Greets a visitor", status: "ready", runnable: true,
    source: { module: PRIVATE, export: "workflow" }, loadError: PRIVATE };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null });
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
      };
      if (path === "/studio/v1/entries/greet") return reply(200, entry);
      if (path === "/studio/v1/threads" && method === "POST") return reply(201, { id: "t1", entryId: "greet" });
      if (path === "/studio/v1/threads/t1/runs" && method === "POST") return reply(202, state.run);
      if (path === "/studio/v1/runs/r1") return reply(state.runStatus, state.runStatus === 200 ? state.run
        : { error: { code: "not_found", message: PRIVATE } });
      if (path === "/studio/v1/runs/r1/join") return reply(200, state.run);
      if (path === "/studio/v1/runs/r1/cancel") { state.run.status = "cancelled"; return reply(200, state.run); }
      return reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, draining: () => state.draining,
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/a2a/greet`;
  const rpc = (method: string, params?: unknown, extra: Record<string, string> = {}, entryId = "greet") =>
    fetch(url.replace(/greet$/, entryId), { method: "POST", headers: { ...headers, ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, params }) });
  return { url, rpc, seen, state, entry };
}
async function result(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ jsonrpc: "2.0", id: 0 });
  expect(body).not.toHaveProperty("error");
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
  return body.result;
}
async function fault(response: Response, status: number, code: number) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ jsonrpc: "2.0", id: 0, error: { code } });
  expect(body).not.toHaveProperty("result");
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}
const sendParams = (v1: boolean, historyLength?: number | null) => ({
  message: { ...(v1 ? { role: "ROLE_USER" } : { kind: "message", role: "user" }), messageId: "m1",
    parts: [{ ...(v1 ? {} : { kind: "text" }), text: "Ada" }] },
  configuration: { blocking: true, ...(historyLength === undefined ? {} : { historyLength }) }
});
const pushUrl = "https://hooks.example.test/callback";
const pushFamilies = [
  ["CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"],
  ["tasks/pushNotificationConfig/set", "tasks/pushNotificationConfig/get", "tasks/pushNotificationConfig/list", "tasks/pushNotificationConfig/delete"]
] as const;
function pushParams(modern: boolean, operation: number, taskId = "r1") {
  return modern ? { taskId, ...(operation === 2 ? {} : { id: "config-1" }), ...(operation === 0 ? { url: pushUrl } : {}) }
    : operation === 0 ? { taskId, pushNotificationConfig: { id: "config-1", url: pushUrl } }
      : { id: taskId, ...(operation === 2 ? {} : { pushNotificationConfigId: "config-1" }) };
}
const agentMessage = (v1: boolean, output: unknown = "Hello, Ada", contextId = "t1") => {
  const part = typeof output === "string" ? { text: output } : { data: { output } };
  return { ...(v1 ? {} : { kind: "message" }), role: v1 ? "ROLE_AGENT" : "agent", messageId: "r1:agent",
    taskId: "r1", contextId, parts: [v1 ? part : { kind: typeof output === "string" ? "text" : "data", ...part }] };
};

describe.each([true, false])("A2A push config module hook modern=%s", (modern) => {
  const methods = pushFamilies[modern ? 0 : 1], version = { "a2a-version": modern ? "1.0" : "0.3" };
  const config = modern ? { taskId: "r1", id: "config-1", url: pushUrl }
    : { taskId: "r1", pushNotificationConfig: { id: "config-1", url: pushUrl } };
  it("routes set/get/list/delete across requests with push delivery enabled", async () => {
    const read = vi.fn(() => ({ allow: true as const }));
    const f = await fixture({ "runs:read": read });
    expect(await result(await f.rpc(methods[0], pushParams(modern, 0), version))).toEqual(config);
    expect(await result(await f.rpc(methods[1], pushParams(modern, 1), version))).toEqual(config);
    expect(await result(await f.rpc(methods[2], pushParams(modern, 2), version)))
      .toEqual(modern ? { configs: [config], nextPageToken: "" } : [config]);
    expect(await result(await f.rpc(methods[3], pushParams(modern, 3), version))).toEqual(modern ? {} : null);
    expect(await result(await f.rpc(methods[2], pushParams(modern, 2), version)))
      .toEqual(modern ? { configs: [], nextPageToken: "" } : []);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ operationId: "getRun", pathname: "/studio/v1/runs/r1" }));
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(f.seen).toHaveLength(5);
    expect(f.seen.every((item) => item.method === "GET" && item.path === "/studio/v1/runs/r1")).toBe(true);
    const card = await (await fetch(`${f.url}/.well-known/agent-card.json`, { headers })).json();
    // P2 delivery replaces the config-only capability refusal; invalid callbacks still fail before work.
    expect(card.capabilities.pushNotifications).toBe(true);
    await fault(await f.rpc(modern ? "SendMessage" : "message/send", {
      ...sendParams(modern), configuration: { pushNotificationConfig: { url: "http://localhost/callback" } }
    }, version), 200, -32602);
  });
  it.each([0, 1, 2, 3])("operation %s reauthorizes every row and masks denial without touching the store", async (operation) => {
    let allowed = true;
    const read = vi.fn(() => allowed ? { allow: true as const } : { allow: false as const, status: 403 as const });
    const f = await fixture({ "runs:read": read });
    await result(await f.rpc(methods[0], pushParams(modern, 0), version));
    allowed = false; f.seen.splice(0); read.mockClear();
    await fault(await f.rpc(methods[operation]!, pushParams(modern, operation), version), 200, -32001);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/studio/v1/runs/r1" }));
    expect(f.seen).toEqual([]);
    allowed = true;
    expect(await result(await f.rpc(methods[1], pushParams(modern, 1), version))).toEqual(config);
  });
  it.each([0, 1, 2, 3])("operation %s masks missing, foreign-entry, mismatched and upstream-denied tasks", async (operation) => {
    const f = await fixture();
    await fault(await f.rpc(methods[operation]!, pushParams(modern, operation, "missing"), version), 200, -32001);
    f.state.run.entryId = "other";
    await fault(await f.rpc(methods[operation]!, pushParams(modern, operation), version), 200, -32001);
    f.state.run.entryId = "greet"; f.state.run.id = "wrong";
    await fault(await f.rpc(methods[operation]!, pushParams(modern, operation), version), 200, -32001);
    f.state.run.id = "r1"; f.state.runStatus = 403;
    await fault(await f.rpc(methods[operation]!, pushParams(modern, operation), version), 200, -32001);
  });
  it("maps module validation faults rather than the old capability refusal", async () => {
    const f = await fixture();
    await fault(await f.rpc(methods[0], modern ? { taskId: "r1", url: "http://localhost/callback" }
      : { taskId: "r1", pushNotificationConfig: { url: "http://localhost/callback" } }, version), 200, -32602);
    await fault(await f.rpc(methods[0], {}, version), 200, -32602);
  });
});

describe("A2A push store isolation", () => {
  it("isolates entry routes and independently hosted upstream objects", async () => {
    const f = await fixture(), g = await fixture();
    await result(await f.rpc(pushFamilies[0][0], pushParams(true, 0)));
    expect(await result(await g.rpc(pushFamilies[0][2], { taskId: "r1" }))).toEqual({ configs: [], nextPageToken: "" });
    f.state.run.entryId = "other";
    expect(await result(await f.rpc(pushFamilies[0][2], { taskId: "r1" }, {}, "other")))
      .toEqual({ configs: [], nextPageToken: "" });
    f.state.run.entryId = "greet";
    expect(await result(await f.rpc(pushFamilies[0][1], pushParams(true, 1))))
      .toEqual({ taskId: "r1", id: "config-1", url: pushUrl });
  });
});

async function restFault(response: Response, status: number, name: string, reason?: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code: status, status: name } });
  expect(body).not.toHaveProperty("jsonrpc");
  expect(body).not.toHaveProperty("result");
  if (reason) expect(body.error.details).toEqual([
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org" }
  ]);
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}

describe("A2A HTTP+JSON module hook", () => {
  it("REST send and GetTask use the same v1 results and history as JSON-RPC", async () => {
    const f = await fixture();
    const params = sendParams(true, 1);
    const rpc = await result(await f.rpc("SendMessage", params, { "a2a-version": "1.0" }));
    const sent = await fetch(`${f.url}/v1/message:send`, { method: "POST", headers, body: JSON.stringify(params) });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual(rpc);
    const task = await result(await f.rpc("GetTask", { id: "r1", historyLength: 1 }));
    const got = await fetch(`${f.url}/v1/tasks/r1?historyLength=1`, { headers });
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(task);
    expect(f.seen.filter((item) => item.method === "POST").map((item) => item.path)).toEqual([
      "/studio/v1/threads", "/studio/v1/threads/t1/runs", "/studio/v1/threads", "/studio/v1/threads/t1/runs"
    ]);
  });
  it("accepts application/a2a+json and bodyless cancellation through the existing handlers", async () => {
    const f = await fixture();
    const sent = await fetch(`${f.url}/v1/message:send`, { method: "POST",
      headers: { ...headers, "content-type": "application/a2a+json" }, body: JSON.stringify(sendParams(true)) });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ task: { id: "r1", status: { state: "TASK_STATE_COMPLETED" } } });
    f.state.run.status = "running";
    const cancelled = await fetch(`${f.url}/v1/tasks/r1:cancel`, { method: "POST", headers: { authorization: headers.authorization } });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ id: "r1", status: { state: "TASK_STATE_CANCELED" } });
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/r1/cancel");
  });
  it("advertises HTTP+JSON after preferred 1.0 and legacy 0.3 JSONRPC interfaces", async () => {
    const f = await fixture();
    const response = await fetch(`${f.url}/.well-known/agent-card.json`, { headers });
    expect(response.status).toBe(200);
    expect((await response.json()).supportedInterfaces).toEqual([
      { url: f.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: f.url, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      { url: `${f.url}/v1`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }
    ]);
  });
  it("maps semantic RPC errors to module HTTP statuses and ErrorInfo reasons", async () => {
    const f = await fixture();
    await restFault(await fetch(`${f.url}/v1/tasks/missing`, { headers }), 404, "NOT_FOUND", "TASK_NOT_FOUND");
    await restFault(await fetch(`${f.url}/v1/tasks/r1:cancel`, { method: "POST", headers, body: "{}" }),
      400, "FAILED_PRECONDITION", "TASK_NOT_CANCELABLE");
    await restFault(await fetch(`${f.url}/v1/message:send`, { method: "POST", headers, body: JSON.stringify({
      // P2 accepts send-time configs; unsafe syntax now produces validation rather than a capability fault.
      ...sendParams(true), configuration: { pushNotificationConfig: { url: "http://localhost/callback" } }
    }) }), 400, "INVALID_ARGUMENT");
    await restFault(await fetch(`${f.url}/v1/message:send`, { method: "POST", headers, body: "{}" }), 400, "INVALID_ARGUMENT");
    await restFault(await fetch(`${f.url}/v1/message:send`, { method: "POST", headers, body: "{" }), 400, "INVALID_ARGUMENT");
    await restFault(await fetch(`${f.url}/v1/tasks`, { headers }), 501, "UNIMPLEMENTED");
  });
  it("preserves host authorization, media type, body-size and draining statuses", async () => {
    const f = await fixture({ "runs:read": () => ({ allow: false, status: 403 }) });
    await restFault(await fetch(`${f.url}/v1/tasks/r1`, { headers }), 403, "PERMISSION_DENIED");
    expect(f.seen).toEqual([]);
    const g = await fixture();
    await restFault(await fetch(`${g.url}/v1/message:send`, { method: "POST",
      headers: { ...headers, "content-type": "text/plain" }, body: "{}" }), 415, "INVALID_ARGUMENT");
    await restFault(await fetch(`${g.url}/v1/message:send`, { method: "POST", headers,
      body: JSON.stringify({ padding: "x".repeat(200_001) }) }), 413, "RESOURCE_EXHAUSTED");
    g.state.draining = true;
    await restFault(await fetch(`${g.url}/v1/message:send`, { method: "POST", headers, body: JSON.stringify(sendParams(true)) }),
      503, "UNAVAILABLE");
    expect(g.seen).toEqual([]);
  });
  it("validates REST routes, verbs and queries before task access or execution", async () => {
    const f = await fixture();
    const wrongVerb = await fetch(`${f.url}/v1/message:send`, { headers });
    expect(wrongVerb.headers.get("allow")).toBe("POST");
    await restFault(wrongVerb, 405, "METHOD_NOT_ALLOWED");
    await restFault(await fetch(`${f.url}/v1/unknown`, { headers }), 404, "NOT_FOUND");
    for (const query of ["historyLength=-1", "historyLength=1&historyLength=2"]) {
      await restFault(await fetch(`${f.url}/v1/tasks/r1?${query}`, { headers }), 400, "INVALID_ARGUMENT");
    }
    // B2 stream routes now dispatch: malformed send params and a terminal subscription replace HTTP 501.
    await restFault(await fetch(`${f.url}/v1/message:stream`, { method: "POST", headers, body: "{}" }), 400, "INVALID_ARGUMENT");
    await restFault(await fetch(`${f.url}/v1/tasks/r1:subscribe`, { method: "POST", headers, body: "{}" }),
      400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION");
    expect(f.seen.map((item) => item.path)).toEqual(["/studio/v1/runs/r1"]);
  });
  it.each(["0.3", "", "2.0"])("REST refuses explicit incompatible A2A version %s before task access", async (version) => {
    const f = await fixture();
    await restFault(await fetch(`${f.url}/v1/tasks/r1`, { headers: { ...headers, "a2a-version": version } }),
      400, "FAILED_PRECONDITION", "VERSION_NOT_SUPPORTED");
    expect(f.seen).toEqual([]);
  });
});

describe("A2A card module hook", () => {
  it("signs the public allowlisted card with a verifiable process-key signature", async () => {
    const f = await fixture();
    const response = await fetch(`${f.url}/.well-known/agent-card.json`, { headers });
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card).toMatchObject({ name: "Greet", description: "Greets a visitor", supportsAuthenticatedExtendedCard: true,
      capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: true, stateTransitionHistory: false } }); // P2 activates delivery.
    expect(card.signatures).toHaveLength(1);
    const publicKey = createPublicKey({ key: publicJwk(cardSigningKey()), format: "jwk" });
    expect(verifyCard(card, publicKey)).toBe(true);
    expect(verifyCard({ ...card, description: "tampered" }, publicKey)).toBe(false);
    // P2 signs an enabled push capability, so disabling it is now the tampering case.
    expect(verifyCard({ ...card, capabilities: { ...card.capabilities, pushNotifications: false } }, publicKey)).toBe(false);
    expect(card).not.toHaveProperty("source");
    expect(card).not.toHaveProperty("loadError");
    for (const field of [PRIVATE, TOKEN, '"privateKey"', '"upstream"']) expect(JSON.stringify(card)).not.toContain(field);
    const protectedHeader = JSON.parse(Buffer.from(card.signatures[0].protected, "base64url").toString("utf8"));
    expect(protectedHeader).toEqual({ alg: "EdDSA", typ: "JOSE", kid: cardSigningKey().kid });
    expect((await (await fetch(`${f.url}/.well-known/agent-card.json`, { headers })).json()).signatures).toEqual(card.signatures);
  });
  it.each(["GetExtendedAgentCard", "agent/getAuthenticatedExtendedCard"])(
    "%s accepts omitted/empty params and signs authorized extended skill modes", async (method) => {
      const read = vi.fn(() => ({ allow: true as const }));
      const f = await fixture({ "entries:read": read });
      const version = { "a2a-version": method.includes("/") ? "0.3" : "1.0" };
      for (const params of [undefined, {}]) {
        const card = await result(await f.rpc(method, params, version));
        expect(card.skills).toEqual([{ id: "greet", name: "Greet", description: "Greets a visitor", tags: method.includes("/") ? [] : ["greet"],
          inputModes: ["text/plain", "application/json"], outputModes: ["text/plain", "application/json"] }]);
        expect(card.capabilities.extendedAgentCard).toBe(true);
        expect(verifyCard(card, createPublicKey(cardSigningKey().privateKey))).toBe(true);
        expect(card).not.toHaveProperty("source");
        expect(card).not.toHaveProperty("loadError");
      }
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/studio/v1/entries/greet" }));
      expect(f.seen.map((item) => item.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/entries/greet"]);
    });
  it("REST extendedAgentCard shares the signed v1 extended result", async () => {
    const f = await fixture();
    const rpc = await result(await f.rpc("GetExtendedAgentCard", {}));
    const response = await fetch(`${f.url}/v1/extendedAgentCard`, { headers });
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card).toEqual(rpc);
    expect(verifyCard(card, createPublicKey(cardSigningKey().privateKey))).toBe(true);
  });
  it.each(["GetExtendedAgentCard", "agent/getAuthenticatedExtendedCard"])(
    "%s rejects invalid params before entry reads and preserves entry authorization", async (method) => {
      const read = vi.fn(() => ({ allow: false as const, status: 403 as const }));
      const f = await fixture({ "entries:read": read });
      // A2A 1.0 §5.7: GetExtendedAgentCard ignores fields it does not define; agent/getAuthenticatedExtendedCard takes none.
      const v1 = method === "GetExtendedAgentCard";
      for (const params of v1 ? [null, [], 1, { tenant: 1 }] : [null, [], 1, { id: "greet" }, { tenant: "unexpected" }]) {
        await fault(await f.rpc(method, params), 200, -32602);
      }
      expect(read).not.toHaveBeenCalled();
      const authorized = v1 ? [{}, { id: "greet" }, { tenant: "unexpected" }] : [{}];
      for (const params of authorized) await fault(await f.rpc(method, params), 403, -32000);
      expect(read).toHaveBeenCalledTimes(authorized.length);
      expect(f.seen).toEqual([]);
    });
  it("retains bearer admission for public and extended cards without upstream disclosure", async () => {
    const f = await fixture();
    for (const authorization of ["", "Bearer invalid"]) {
      expect((await fetch(`${f.url}/.well-known/agent-card.json`, { headers: { ...headers, authorization } })).status).toBe(401);
      expect((await f.rpc("GetExtendedAgentCard", {}, { authorization })).status).toBe(401);
      expect((await f.rpc("agent/getAuthenticatedExtendedCard", {}, { authorization })).status).toBe(401);
      expect((await fetch(`${f.url}/v1/extendedAgentCard`, { headers: { ...headers, authorization } })).status).toBe(401);
    }
    expect(f.seen).toEqual([]);
  });
});

describe.each([true, false])("A2A history module hook v1=%s", (v1) => {
  const version = { "a2a-version": v1 ? "1.0" : "0.3" };
  const get = v1 ? "GetTask" : "tasks/get", send = v1 ? "SendMessage" : "message/send";
  it.each([1, 100])("GetTask returns only the available agent message at limit %s", async (historyLength) => {
    const f = await fixture();
    const task = await result(await f.rpc(get, { id: "r1", historyLength }, version));
    expect(task.history).toEqual([agentMessage(v1)]);
    expect(task.artifacts).toHaveLength(1);
    expect(f.seen.map((item) => item.path)).toEqual(["/studio/v1/runs/r1"]);
  });
  it.each([0, null, undefined])("GetTask omits history at unset/zero limit %s", async (historyLength) => {
    const f = await fixture();
    expect(await result(await f.rpc(get, { id: "r1", historyLength }, version))).not.toHaveProperty("history");
  });
  it.each([0, 1])("SendMessage honours configuration.historyLength %s after joining", async (historyLength) => {
    const f = await fixture();
    const response = await result(await f.rpc(send, sendParams(v1, historyLength), version));
    const task = v1 ? response.task : response;
    if (historyLength) expect(task.history).toEqual([agentMessage(v1)]);
    else expect(task).not.toHaveProperty("history");
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/r1/join");
    expect(f.seen.filter((item) => item.method === "POST")).toHaveLength(2);
  });
  it("history uses actual data output and the run id when there is no thread", async () => {
    const f = await fixture(); f.state.run.output = { answer: 42 }; f.state.run.threadId = null;
    expect((await result(await f.rpc(get, { id: "r1", historyLength: 1 }, version))).history)
      .toEqual([agentMessage(v1, { answer: 42 }, "r1")]);
  });
  it.each(["running", "waiting", "failed", "cancelled"])("does not invent history for %s", async (status) => {
    const f = await fixture(); f.state.run.status = status;
    expect(await result(await f.rpc(get, { id: "r1", historyLength: 1 }, version))).not.toHaveProperty("history");
  });
  it("history does not bypass per-row authorization or entry association", async () => {
    const read = vi.fn(() => ({ allow: false as const, status: 403 as const }));
    const f = await fixture({ "runs:read": read });
    await fault(await f.rpc(get, { id: "r1", historyLength: 1 }, version), 403, -32000);
    expect(f.seen).toEqual([]);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/studio/v1/runs/r1" }));
    const g = await fixture(); g.state.run.entryId = "other";
    await fault(await g.rpc(get, { id: "r1", historyLength: 1 }, version), 200, -32001);
  });
});
