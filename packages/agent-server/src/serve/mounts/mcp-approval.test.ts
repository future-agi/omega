import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer } from "@omega/studio";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";
import type { ServeMountContext } from "./types.js";

const TOKEN = Buffer.alloc(32, 11).toString("base64url");
const PRIVATE = Buffer.alloc(32, 12).toString("base64url");
const REVISION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
const CALL = { name: "greet", arguments: { input: { name: "Ada" } }, _meta: META };
const HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => { resolve = yes; });
  return { promise, resolve };
}
function waiting(checkpointId = "checkpoint-1", nodeId = "approve") {
  return {
    id: "run-1", status: "waiting", lastCheckpointId: checkpointId, output: null,
    checkpoints: [{ id: checkpointId, phase: "waiting", nextNodeIds: [nodeId] }],
    approvals: [{ runId: "run-1", checkpointId, nodeId, approvalId: nodeId, reason: PRIVATE, input: PRIVATE }],
  };
}
async function fixture(options: Partial<Pick<FrontServerOptions, "auth" | "authenticate" | "upstream">> = {}) {
  const seen: Array<{ method: string; path: string; body: unknown; prefer: string | undefined }> = [];
  const state = {
    run: waiting() as Record<string, unknown>,
    next: { id: "run-1", status: "succeeded", output: { approved: true } } as Record<string, unknown>,
    draining: false, failResume: false, beforeResume: async () => {},
  };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null, prefer: req.headers.prefer });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries/greet" || path === "/studio/v1/entries/other") {
        return reply(200, { id: path.endsWith("greet") ? "greet" : "other", status: "ready", runnable: true });
      }
      if (path === "/studio/v1/runs" && method === "POST") return reply(202, { id: "run-1", status: "running" });
      if (["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/join"].includes(path)) return reply(200, state.run);
      if (path === "/studio/v1/runs/run-1/resume" && method === "POST") {
        await state.beforeResume();
        if (state.failResume) return reply(500, { error: { code: "unknown", message: PRIVATE } });
        state.run = state.next;
        return reply(202, { id: "run-1", status: "running" });
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  let context: ServeMountContext | undefined;
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    mounts: [{ ...mcpMount, handle: (c) => { context = c; return mcpMount.handle(c); } }],
    ...options,
  });
  cleanups.push(() => front.close(100));
  const post = (params: Record<string, unknown> = CALL, headers: Record<string, string> = HEADERS, method = "tools/call") =>
    fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const resumes = () => seen.filter((request) => request.path.endsWith("/resume"));
  return { state, seen, front, post, resumes, context: () => context! };
}
async function issued(f: Awaited<ReturnType<typeof fixture>>, params: Record<string, unknown> = CALL) {
  const response = await f.post(params);
  expect(response.status).toBe(200);
  const result = (await response.json()).result;
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const keys = Object.keys(result.inputRequests);
  expect(keys).toHaveLength(1);
  return { result, key: keys[0] as string, token: result.requestState as string };
}
function continuation(token: string, key: string, approved = true) {
  return { ...CALL, requestState: token, inputResponses: { [key]: { action: "accept", content: { approved } } } };
}
async function invalidState(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
}

describe("bounded deployment MCP approval continuation", () => {
  it("emits the exact single-form wire shape without exposing private approval input or reason", async () => {
    const f = await fixture(), { result, key, token } = await issued(f);
    expect(result).toEqual({
      resultType: "input_required", requestState: token,
      inputRequests: { [key]: { method: "elicitation/create", params: {
        mode: "form", message: "Workflow approval is required.",
        requestedSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"], additionalProperties: false },
      } } },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "omega serve", version: "1.0" } },
    });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    expect(f.resumes()).toEqual([]);
  });

  it.each([
    [CALL, {}], [CALL, { ...HEADERS, "MCP-Protocol-Version": "2025-11-25" }],
    [{ ...CALL, _meta: {} }, HEADERS],
    [{ ...CALL, _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2025-11-25" } }, HEADERS],
    [{ ...CALL, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: true } } } }, HEADERS],
    [CALL, { "MCP-Protocol-Version": REVISION }],
    [CALL, { ...HEADERS, "Mcp-Method": "tools/list" }],
    [CALL, { ...HEADERS, "Mcp-Name": "other" }],
  ])("refuses missing or inconsistent admission metadata case %# before upstream work", async (params, headers) => {
    const f = await fixture();
    const response = await f.post(params, headers as Record<string, string>);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32600);
    expect(f.seen).toEqual([]);
  });

  it("explicitly refuses 2026 initialization rather than advertising an unimplemented session contract", async () => {
    const f = await fixture();
    const response = await f.post({ protocolVersion: REVISION, capabilities: {}, clientInfo: { name: "fixture", version: "1" }, _meta: META },
      { ...HEADERS, "Mcp-Method": "initialize" }, "initialize");
    expect(response.status).toBe(400);
    expect((await response.json()).result).toBeUndefined();
    const headerless = await f.post({ protocolVersion: REVISION, capabilities: {}, clientInfo: { name: "fixture", version: "1" } }, {}, "initialize");
    expect(headerless.status).toBe(400);
    expect((await headerless.json()).result).toBeUndefined();
    expect(f.seen).toEqual([]);
  });

  it.each(["running", "interrupted", "paused", "failed", "cancelled"])("never turns %s into an approval form", async (status) => {
    const f = await fixture(); f.state.run = { ...waiting(), status };
    const body = await (await f.post()).json();
    expect(body.result).toEqual({ content: [{ type: "text", text: JSON.stringify({ status }) }], isError: true });
  });

  it.each([
    { approvals: [] }, { approvals: [waiting().approvals[0], waiting().approvals[0]] },
    { lastCheckpointId: "different" }, { checkpoints: [{ id: "checkpoint-1", phase: "after_superstep", nextNodeIds: ["approve"] }] },
    { approvals: [{ ...waiting().approvals[0], nodeId: "other" }] },
    { approvals: [{ ...waiting().approvals[0], runId: "other" }] },
    { approvals: [{ ...waiting().approvals[0], checkpointId: "other" }] },
  ])("does not issue state for a non-current or non-single approval case %#", async (change) => {
    const f = await fixture(); f.state.run = { ...waiting(), ...change };
    const body = await (await f.post()).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.requestState).toBeUndefined();
  });

  it("resumes only the server-bound run/checkpoint in background and joins its output", async () => {
    const f = await fixture(), { token, key } = await issued(f);
    const response = await f.post(continuation(token, key));
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.resumes()).toHaveLength(1);
    expect(f.resumes()[0]).toMatchObject({ method: "POST", path: "/studio/v1/runs/run-1/resume", prefer: "respond-async",
      body: { checkpointId: "checkpoint-1", approval: { nodeId: "approve", approved: true } } });
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs")).toHaveLength(1);
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/run-1/join");
  });

  it("submits the exact reviewed approval identity with the decision", async () => {
    const f = await fixture(), binding = `approval:v1:${"a".repeat(64)}`;
    f.state.run = { ...waiting(), approvals: [{ ...waiting().approvals[0], id: binding }] };
    const { token, key } = await issued(f);
    expect((await f.post(continuation(token, key))).status).toBe(200);
    expect(f.resumes()[0]?.body).toEqual({ checkpointId: "checkpoint-1", metadata: { workflowApprovals: { [binding]: true } } });
  });

  it("refuses replacement review input at the same waiting checkpoint", async () => {
    const f = await fixture(), review = (nibble: string) => ({ ...waiting(),
      approvals: [{ ...waiting().approvals[0], id: `approval:v1:${nibble.repeat(64)}` }] });
    f.state.run = review("a");
    const { token, key } = await issued(f);
    f.state.run = review("b");
    await invalidState(await f.post(continuation(token, key)));
    expect(f.resumes()).toEqual([]);
  });

  it.each([{}, { action: "accept" }, { action: "accept", content: {} },
    { action: "accept", content: { approved: "true" } }, { action: "accept", content: { approved: null } },
    { action: "accept", content: { approved: true, extra: true } },
    { action: "accept", content: { approved: true }, extra: true },
  ])("refuses malformed or unsupported answer %# as a form mismatch before claiming valid state", async (answer) => {
    const f = await fixture(), { token, key } = await issued(f);
    const response = await f.post({ ...continuation(token, key), inputResponses: { [key]: answer } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
    expect(f.resumes()).toEqual([]);
    expect((await f.post(continuation(token, key, false))).status).toBe(200);
    expect(f.resumes()[0]?.body).toEqual({ checkpointId: "checkpoint-1", approval: { nodeId: "approve", approved: false, reason: "Rejected by the MCP client." } });
  });

  it.each([
    { name: "absent inputResponses", inputResponses: undefined },
    { name: "empty inputResponses", inputResponses: {} },
    { name: "only an unsolicited key", inputResponses: { wrong: { action: "not-requested" } } },
  ])("re-asks the identical round for $name without consuming valid state", async ({ inputResponses }) => {
    const read = vi.fn();
    const f = await fixture({ auth: { "runs:read": (request) => { read(request); return { allow: true }; } } });
    const { result, token, key } = await issued(f);
    const offset = f.seen.length;
    read.mockClear();
    const response = await f.post({ ...CALL, requestState: token,
      ...(inputResponses === undefined ? {} : { inputResponses }) });
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual(result);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ operationId: "getRun", resource: "runs", action: "read" }));
    expect(f.seen.slice(offset)).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
    expect(f.resumes()).toEqual([]);
    const completed = await f.post(continuation(token, key));
    expect(completed.status).toBe(200);
    expect((await completed.json()).result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.resumes()).toHaveLength(1);
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs")).toHaveLength(1);
  });

  it("ignores unsolicited keys when accepting an answer and replaying its outcome", async () => {
    const f = await fixture(), { token, key } = await issued(f), params = continuation(token, key);
    const first = await f.post({ ...params, inputResponses: { ...params.inputResponses, extra: null } });
    expect(first.status).toBe(200);
    const completed = await first.json();
    expect(completed.result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.resumes()).toHaveLength(1);
    const replay = await f.post({ ...params, inputResponses: {
      ...params.inputResponses, extra: { action: "not-requested" }, another: { action: "cancel" },
    } });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(completed);
    expect(f.resumes()).toHaveLength(1);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
  });

  it.each([
    { name: "string approval", answer: { action: "accept", content: { approved: "true" } } },
    { name: "extra content key", answer: { action: "accept", content: { approved: true, extra: true } } },
    { name: "unknown action", answer: { action: "unknown", content: { approved: true } } },
  ])("reports a form mismatch for $name and leaves the round answerable", async ({ answer }) => {
    const f = await fixture(), { token, key } = await issued(f);
    const response = await f.post({ ...continuation(token, key), inputResponses: { [key]: answer } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
    expect(f.resumes()).toEqual([]);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
    const completed = await f.post(continuation(token, key));
    expect(completed.status).toBe(200);
    expect((await completed.json()).result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.resumes()).toHaveLength(1);
  });

  it.each([
    { name: "a later checkpoint", run: waiting("checkpoint-2") },
    { name: "a completed run", run: { id: "run-1", status: "succeeded", output: "complete" } },
    { name: "a mismatched run id", run: { ...waiting(), id: "other" } },
  ])("refuses to re-ask after reading $name without writing", async ({ run }) => {
    const f = await fixture(), { token } = await issued(f), offset = f.seen.length;
    f.state.run = run;
    await invalidState(await f.post({ ...CALL, requestState: token }));
    expect(f.seen.slice(offset)).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
    expect(f.resumes()).toEqual([]);
  });

  it("refuses a tampered re-ask token before upstream work and preserves the original round", async () => {
    const f = await fixture(), { token, key } = await issued(f), offset = f.seen.length;
    const tampered = `${token[0] === "A" ? "B" : "A"}${token.slice(1)}`;
    await invalidState(await f.post({ ...CALL, requestState: tampered }));
    expect(f.seen.slice(offset)).toEqual([]);
    expect(f.resumes()).toEqual([]);
    expect((await f.post(continuation(token, key))).status).toBe(200);
    expect(f.resumes()).toHaveLength(1);
  });

  it.each([
    { name: "null", inputResponses: null },
    { name: "array", inputResponses: [] },
    { name: "string", inputResponses: "not-an-object" },
  ])("rejects $name inputResponses as invalid parameters without consuming state", async ({ inputResponses }) => {
    const f = await fixture(), { token, key } = await issued(f), offset = f.seen.length;
    const response = await f.post({ ...CALL, requestState: token, inputResponses });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Invalid parameters" } });
    expect(f.seen.slice(offset)).toEqual([]);
    expect(f.resumes()).toEqual([]);
    expect((await f.post(continuation(token, key))).status).toBe(200);
    expect(f.resumes()).toHaveLength(1);
  });

  it("still refuses first-call inputResponses without requestState before upstream work", async () => {
    const f = await fixture();
    await invalidState(await f.post({ ...CALL, inputResponses: {
      "checkpoint-1": { action: "accept", content: { approved: true } },
    } }));
    expect(f.seen).toEqual([]);
    const { token, key } = await issued(f);
    expect((await f.post(continuation(token, key))).status).toBe(200);
    expect(f.resumes()).toHaveLength(1);
  });

  it("binds tool, canonical arguments and absent-versus-empty context without accepting client run ids", async () => {
    const f = await fixture(), { token, key } = await issued(f);
    for (const change of [{ name: "other" }, { arguments: { input: { name: "Mallory" } } }, { context: {} }, { requestState: "run-1" },
      { requestState: `${token[0] === "A" ? "B" : "A"}${token.slice(1)}` }]) {
      await invalidState(await f.post({ ...continuation(token, key), ...change }, { ...HEADERS, "Mcp-Name": change.name ?? "greet" }));
    }
    expect((await f.post(continuation(token, key))).status).toBe(200);
    expect(f.resumes()).toHaveLength(1);
  });

  it("uses fresh authenticated id and tenant attributes, not caller context, as continuation identity", async () => {
    let identity = { kind: "user" as const, id: "person-1", attributes: { tenant: "tenant-1" } };
    const f = await fixture({ authenticate: () => identity });
    const context = { principal: { kind: "user", id: "person-2" }, tenant: "tenant-2", workflowApprovals: { approve: true } };
    const { token, key } = await issued(f, { ...CALL, context });
    for (const other of [{ ...identity, id: "person-2" }, { ...identity, attributes: { tenant: "tenant-2" } }]) {
      identity = other;
      await invalidState(await f.post({ ...continuation(token, key), context }));
    }
    identity = { kind: "user", id: "person-1", attributes: { tenant: "tenant-1" } };
    expect((await f.post({ ...continuation(token, key), context })).status).toBe(200);
    expect(f.resumes()).toHaveLength(1);
    expect(f.seen.find((request) => request.path === "/studio/v1/runs")?.body).toEqual({ entry: "greet", input: CALL.arguments.input, metadata: { mcpContext: context } });
  });

  it("keeps equivalent authenticated attributes bound across nested key reordering and cached replay", async () => {
    let attributes: Record<string, unknown> = { tenant: "tenant-1", scope: { region: "west", roles: ["reviewer"], policy: { read: true, update: true } } };
    const f = await fixture({ authenticate: () => ({ kind: "user", id: "person-1", attributes }) });
    const { token, key } = await issued(f), params = continuation(token, key);
    attributes = { scope: { policy: { update: true, read: true }, roles: ["reviewer"], region: "west" }, tenant: "tenant-1" };
    const first = await f.post(params);
    expect(first.status).toBe(200);
    const completed = await first.json();
    attributes = { tenant: "tenant-1", scope: { roles: ["reviewer"], region: "west", policy: { read: true, update: true } } };
    const replay = await f.post(params);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(completed);
    expect(f.resumes()).toHaveLength(1);
    attributes = { ...attributes, tenant: "tenant-2" };
    await invalidState(await f.post(params));
    expect(f.resumes()).toHaveLength(1);
  });

  it("refuses unserializable authenticated attributes before issuing or using state", async () => {
    const f = await fixture({ authenticate: () => ({ kind: "user", id: "person", attributes: { tenant: undefined } }) });
    expect((await f.post()).status).toBe(401);
    expect(f.seen).toEqual([]);
  });

  it("isolates identical token identities across front instances", async () => {
    const a = await fixture(), b = await fixture(), { token, key } = await issued(a);
    await invalidState(await b.post(continuation(token, key)));
    expect(b.seen).toEqual([]);
    expect((await a.post(continuation(token, key))).status).toBe(200);
  });

  it.each(["checkpoint", "node", "status", "run"])("refuses a stale %s before the resume POST", async (change) => {
    const f = await fixture(), { token, key } = await issued(f);
    f.state.run = change === "checkpoint" ? waiting("checkpoint-2") : change === "node"
      ? { ...waiting(), approvals: [{ ...waiting().approvals[0], nodeId: "not-current" }] }
      : { ...waiting(), [change === "run" ? "id" : "status"]: change === "run" ? "other" : "running" };
    await invalidState(await f.post(continuation(token, key)));
    expect(f.resumes()).toEqual([]);
  });

  it("reauthorizes execute and every cached replay even after the waiting checkpoint is consumed", async () => {
    let denied = false;
    const f = await fixture({ auth: { "runs:read": () => denied ? { allow: false, status: 404, reason: PRIVATE } : { allow: true } } });
    const { token, key } = await issued(f), params = continuation(token, key);
    const completed = await (await f.post(params)).json();
    denied = true;
    await invalidState(await f.post(params));
    denied = false;
    expect(await (await f.post(params)).json()).toEqual(completed);
    expect(f.resumes()).toHaveLength(1);
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs/run-1")).toHaveLength(2);
  });

  it("refuses newly revoked run-read and run-update permission without leaking upstream details", async () => {
    for (const permission of ["runs:read", "runs:update"] as const) {
      let denied = false;
      const f = await fixture({ auth: { [permission]: () => denied ? { allow: false, status: 403, reason: PRIVATE } : { allow: true } } });
      const { token, key } = await issued(f); denied = true;
      await invalidState(await f.post(continuation(token, key)));
      expect(f.resumes()).toEqual([]);
    }
  });

  it("shares one in-flight write among duplicates and rejects changed answers", async () => {
    const f = await fixture(), { token, key } = await issued(f), gate = deferred(), entered = deferred();
    f.state.beforeResume = async () => { entered.resolve(); await gate.promise; };
    const first = f.post(continuation(token, key));
    await entered.promise;
    const second = f.post(continuation(token, key));
    try { await invalidState(await f.post(continuation(token, key, false))); }
    finally { gate.resolve(); }
    const [a, b] = await Promise.all([first, second]);
    expect(await a.json()).toEqual(await b.json());
    expect(f.resumes()).toHaveLength(1);
  });

  it("latches an unknown resume outcome and never blindly retries the write", async () => {
    const f = await fixture(), { token, key } = await issued(f); f.state.failResume = true;
    await invalidState(await f.post(continuation(token, key)));
    f.state.failResume = false;
    await invalidState(await f.post(continuation(token, key)));
    expect(f.resumes()).toHaveLength(1);
  });

  it("binds subsequent rounds to new checkpoints and replays the original round's exact outcome", async () => {
    const f = await fixture(), first = await issued(f); f.state.next = waiting("checkpoint-2", "second");
    const next = await (await f.post(continuation(first.token, first.key))).json();
    expect(next.result.resultType).toBe("input_required");
    expect(next.result.requestState).not.toBe(first.token);
    f.state.next = { id: "run-1", status: "succeeded", output: "complete" };
    expect((await f.post(continuation(next.result.requestState, Object.keys(next.result.inputRequests)[0]!))).status).toBe(200);
    expect(await (await f.post(continuation(first.token, first.key))).json()).toEqual(next);
    expect(f.resumes()).toHaveLength(2);
  });

  it("refuses new resumes while draining, including drain begun during resume authorization", async () => {
    let beginDrain = () => {};
    const f = await fixture({ auth: { "runs:update": () => { beginDrain(); return { allow: true }; } } });
    const { token, key } = await issued(f);
    f.state.draining = true;
    expect((await f.post(continuation(token, key))).status).toBe(503);
    f.state.draining = false;
    beginDrain = () => { f.state.draining = true; };
    const response = await f.post(continuation(token, key));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await response.text()).not.toContain(PRIVATE);
    expect(f.resumes()).toEqual([]);
  });

  it("rechecks store lifetime after asynchronous resume authorization, before dispatching the write", async () => {
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    let expire = false;
    const f = await fixture({ auth: { "runs:update": () => {
      if (expire) clock.mockReturnValue(now + 86_400_000);
      return { allow: true };
    } } });
    const { token, key } = await issued(f); expire = true;
    await invalidState(await f.post(continuation(token, key)));
    expect(f.resumes()).toEqual([]);
  });

  it("does not resume after real front close begins during delayed authorization", async () => {
    const entered = deferred(), release = deferred();
    const f = await fixture({ auth: { "runs:update": async () => {
      entered.resolve(); await release.promise; return { allow: true };
    } } });
    const { token, key } = await issued(f);
    const pending = f.post(continuation(token, key));
    await entered.promise;
    const closing = f.front.close(1000);
    release.resolve();
    await invalidState(await pending);
    await closing;
    expect(f.resumes()).toEqual([]);
  });

  it.each(["close", "raw-close"])("disposes the actual instance store on %s and retains injected mounts", async (mode) => {
    const f = await fixture(); await issued(f);
    const store = f.context().mcpContinuation!;
    expect(store).toBeDefined();
    if (mode === "close") await f.front.close(100);
    else await new Promise<void>((resolve) => { f.front.server.closeAllConnections(); f.front.server.close(() => resolve()); });
    expect(() => store.mint({ caller: "fixture", tool: "greet", arguments: {}, context: null, runId: "other", checkpointId: "other" })).toThrow();
  });

  it("expires endpoint state at the default 24-hour paused lifetime", async () => {
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    const f = await fixture(), { token, key } = await issued(f);
    clock.mockReturnValue(now + 86_400_000);
    await invalidState(await f.post(continuation(token, key)));
    expect(f.resumes()).toEqual([]);
  });

  it("bounds the actual instance to 128 entries without evicting a valid continuation", async () => {
    const f = await fixture(), { token, key } = await issued(f), store = f.context().mcpContinuation!;
    for (let i = 1; i < 128; i++) store.mint({ caller: "fixture", tool: "greet", arguments: {}, context: null, runId: `other-${i}`, checkpointId: "cp" });
    expect(() => store.mint({ caller: "fixture", tool: "greet", arguments: {}, context: null, runId: "overflow", checkpointId: "cp" })).toThrow();
    expect((await f.post(continuation(token, key))).status).toBe(200);
  });

  it("continues an actual Studio approval workflow under the same durable run, without model calls", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const workflow: AgentWorkflow = { id: "greet", name: "Approval fixture", entryNodeIds: ["approve"], outputNodeId: "final",
      nodes: [{ id: "approve", kind: "approval", config: { reason: PRIVATE } }, { id: "final", kind: "output" }],
      edges: [{ id: "approved-final", source: "approve", target: "final" }] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const f = await fixture({ upstream: { host: studio.host, port: studio.port, token: PRIVATE } });
    const context = { locale: "fr", workflowApprovals: { approve: true }, userId: "not-an-identity" };
    const { token, key } = await issued(f, { ...CALL, context });
    const before = await store.list();
    expect(before).toHaveLength(1);
    expect(before[0]?.status).toBe("waiting");
    const response = await f.post({ ...continuation(token, key), context });
    expect(response.status).toBe(200);
    expect((await response.json()).result.isError).toBe(false);
    const after = await store.list();
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before[0]?.id);
    expect(after[0]?.status).toBe("succeeded");
    const record = await store.get(after[0]!.id);
    expect(record?.input.metadata?.mcpContext).toEqual(context);
    expect(record?.input.metadata?.workflowApprovals).toEqual({ approve: true });
    expect(record?.input.userId).toBeUndefined();
    expect(f.seen).toEqual([]);
  });
});

describe("MCP approval re-ask authorization and absolute lifetime", () => {
  it("refuses a run-read-denied re-ask without leaking details or consuming the round, then completes the same token", async () => {
    let denied = false;
    const read = vi.fn();
    const f = await fixture({ auth: { "runs:read": (request) => {
      read(request);
      return denied ? { allow: false, status: 403, reason: PRIVATE } : { allow: true };
    } } });
    const { result, token, key } = await issued(f), offset = f.seen.length;
    const mint = vi.spyOn(f.context().mcpContinuation!, "mint");
    read.mockClear();
    denied = true;
    const refused = await f.post({ ...CALL, requestState: token });
    expect(await refused.clone().text()).not.toContain(PRIVATE);
    await invalidState(refused);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ operationId: "getRun", resource: "runs", action: "read" }));
    expect(f.seen.slice(offset)).toEqual([]);
    expect(f.resumes()).toEqual([]);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
    expect(mint).not.toHaveBeenCalled();

    denied = false;
    read.mockClear();
    const reasked = await f.post({ ...CALL, requestState: token });
    expect(reasked.status).toBe(200);
    expect((await reasked.json()).result).toEqual(result);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ operationId: "getRun", resource: "runs", action: "read" }));
    expect(f.seen.slice(offset)).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
    expect(f.resumes()).toEqual([]);
    expect(mint).not.toHaveBeenCalled();

    const completed = await f.post(continuation(token, key));
    expect(completed.status).toBe(200);
    expect((await completed.json()).result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.resumes()).toHaveLength(1);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs")).toHaveLength(1);
    expect(mint).not.toHaveBeenCalled();
  });

  it("refuses a re-ask that expires while its authorized getRun is delayed, without writing", async () => {
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    const entered = deferred(), release = deferred();
    let holdRead = false;
    const f = await fixture({ auth: { "runs:read": async (request) => {
      if (holdRead && request.operationId === "getRun") { entered.resolve(); await release.promise; }
      return { allow: true };
    } } });
    const { token } = await issued(f), offset = f.seen.length;
    holdRead = true;
    const pending = f.post({ ...CALL, requestState: token });
    await entered.promise;
    clock.mockReturnValue(now + 86_400_001);
    release.resolve();
    await invalidState(await pending);
    expect(f.seen.slice(offset)).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
    expect(f.resumes()).toEqual([]);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
  });

  it("refuses a re-ask after real front close begins during its delayed getRun authorization, without writing", async () => {
    const entered = deferred(), release = deferred();
    let holdRead = false;
    const f = await fixture({ auth: { "runs:read": async (request) => {
      if (holdRead && request.operationId === "getRun") { entered.resolve(); await release.promise; }
      return { allow: true };
    } } });
    const { token } = await issued(f), offset = f.seen.length;
    holdRead = true;
    const pending = f.post({ ...CALL, requestState: token });
    await entered.promise;
    const closing = f.front.close(1000);
    release.resolve();
    try { await invalidState(await pending); }
    finally { await closing; }
    expect(f.seen.slice(offset)).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
    expect(f.resumes()).toEqual([]);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
  });

  it("keeps repeated re-asks on the same token without minting or extending its 24-hour lifetime", async () => {
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now);
    const f = await fixture(), { result, token, key } = await issued(f);
    const mint = vi.spyOn(f.context().mcpContinuation!, "mint");
    for (const elapsed of [60_000, 3_600_000, 43_200_000, 86_399_999]) {
      clock.mockReturnValue(now + elapsed);
      const offset = f.seen.length;
      const response = await f.post({ ...CALL, requestState: token });
      expect(response.status).toBe(200);
      expect((await response.json()).result).toEqual(result);
      expect(f.seen.slice(offset)).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
      expect(mint).not.toHaveBeenCalled();
    }
    const offset = f.seen.length;
    clock.mockReturnValue(now + 86_400_001);
    await invalidState(await f.post(continuation(token, key)));
    expect(f.seen.slice(offset)).toEqual([]);
    expect(f.resumes()).toEqual([]);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs")).toHaveLength(1);
    expect(mint).not.toHaveBeenCalled();
  });
});

describe("MCP elicitation capability declaration (A1-HITL-155)", () => {
  const caps = (elicitation: unknown) => ({ ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation } });

  it("treats the documented empty elicitation declaration as form support through issue and continuation", async () => {
    const empty = caps({});
    const f = await fixture(), { result, key, token } = await issued(f, { ...CALL, _meta: empty });
    expect(result.inputRequests[key].params.mode).toBe("form");
    const response = await f.post({ ...continuation(token, key), _meta: empty });
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.resumes()).toHaveLength(1);
  });

  it.each([null, true, 1, "form", [], [{}], { form: null }, { form: [] }, { form: true }])(
    "keeps refusing elicitation %j as -32600 before upstream work", async (elicitation) => {
      const f = await fixture();
      const response = await f.post({ ...CALL, _meta: caps(elicitation) });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe(-32600);
      expect(f.seen).toEqual([]);
    });

  it("does not let an inherited form property establish form support", async () => {
    const f = await fixture();
    for (const elicitation of ['{"__proto__":{"form":{}}}']) {
      const capabilities = `{"elicitation":${elicitation}}`;
      const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"greet","arguments":{"input":{"name":"Ada"}},` +
        `"_meta":{"io.modelcontextprotocol/protocolVersion":"${REVISION}","io.modelcontextprotocol/clientCapabilities":${capabilities}}}}`;
      const response = await fetch(`http://127.0.0.1:${f.front.port}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...HEADERS }, body });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe(-32600);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("MCP pause-time form capability requirements (A1-HITL-151/152/154)", () => {
  const withCapabilities = (capabilities: unknown) => ({ ...META, "io.modelcontextprotocol/clientCapabilities": capabilities });
  const withoutForm = [
    { name: "absent elicitation", capabilities: {} },
    { name: "URL-only elicitation", capabilities: { elicitation: { url: {} } } },
  ];
  const capabilityError = async (response: Response) => {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0", id: 1,
      error: {
        code: -32021,
        message: "This tool asks for human input and needs form elicitation.",
        data: { requiredCapabilities: { elicitation: { form: {} } } },
      },
    });
  };

  it.each(withoutForm)("completes a non-interactive run with $name", async ({ capabilities }) => {
    const f = await fixture();
    f.state.run = { id: "run-1", status: "succeeded", output: { greeting: "Hello, Ada" } };
    const response = await f.post({ ...CALL, _meta: withCapabilities(capabilities) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1,
      result: { content: [{ type: "text", text: '{"greeting":"Hello, Ada"}' }], isError: false } });
    expect(f.seen.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "GET", path: "/studio/v1/entries/greet" },
      { method: "POST", path: "/studio/v1/runs" },
      { method: "GET", path: "/studio/v1/runs/run-1/join" },
    ]);
    expect(f.seen[1]).toMatchObject({ body: { entry: "greet", input: CALL.arguments.input }, prefer: "respond-async" });
  });

  it.each(withoutForm)("returns only the documented form requirement at an eligible approval with $name", async ({ capabilities }) => {
    const f = await fixture({ authenticate: () => ({ kind: "user", id: "fixture-user", attributes: { tenant: PRIVATE } }) });
    f.state.run = { ...waiting(), output: PRIVATE, requestState: PRIVATE,
      error: { message: PRIVATE, stack: PRIVATE, data: { requiredCapabilities: { elicitation: { url: {} } }, private: PRIVATE } } };
    await capabilityError(await f.post({ ...CALL, _meta: withCapabilities(capabilities) }));
    // The original run stays paused: no cancellation, approval write, or automatic restart/recovery.
    expect(f.seen.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "GET", path: "/studio/v1/entries/greet" },
      { method: "POST", path: "/studio/v1/runs" },
      { method: "GET", path: "/studio/v1/runs/run-1/join" },
    ]);
    expect(f.state.run.status).toBe("waiting");
    expect(f.resumes()).toEqual([]);
    expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
  });

  it.each([
    { name: "null metadata", meta: null },
    { name: "array metadata", meta: [] },
    { name: "scalar metadata", meta: "invalid" },
    { name: "absent capabilities", meta: { "io.modelcontextprotocol/protocolVersion": REVISION } },
    { name: "null capabilities", meta: withCapabilities(null) },
    { name: "array capabilities", meta: withCapabilities([]) },
    { name: "boolean capabilities", meta: withCapabilities(true) },
    { name: "string capabilities", meta: withCapabilities("elicitation") },
  ])("still rejects $name before any upstream operation", async ({ meta }) => {
    const f = await fixture();
    const response = await f.post({ ...CALL, _meta: meta });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe(-32600);
    expect(body.error.data).toBeUndefined();
    expect(f.seen).toEqual([]);
  });

  it.each([
    { name: "ordinary failure", run: { id: "run-1", status: "failed", error: { message: PRIVATE } } },
    { name: "wait without an approval", run: { ...waiting(), approvals: [] } },
    { name: "non-current approval", run: { ...waiting(), lastCheckpointId: "different" } },
  ])("does not claim a form requirement for $name", async ({ run }) => {
    const f = await fixture(); f.state.run = run;
    const response = await f.post({ ...CALL, _meta: withCapabilities({}) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(true);
    expect(body.result.requestState).toBeUndefined();
    expect(body.result.inputRequests).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
    expect(f.seen.filter((request) => request.method === "POST").map((request) => request.path)).toEqual(["/studio/v1/runs"]);
  });

  it("keeps authentication and run-creation authorization ahead of capability deferral", async () => {
    const f = await fixture({ auth: { "runs:create": () => ({ allow: false, status: 403, reason: PRIVATE }) } });
    const params = { ...CALL, _meta: withCapabilities({}) };
    expect((await f.post(params, { ...HEADERS, authorization: "" })).status).toBe(401);
    expect(f.seen).toEqual([]);
    const response = await f.post(params);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Operation not permitted" } });
    expect(f.seen).toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/entries/greet" })]);
  });

  it.each(["re-ask", "accept", "decline", "cancel"] as const)(
    "refuses a capability-less %s without writing or consuming the form-capable continuation", async (action) => {
      const f = await fixture(), { token, key } = await issued(f), offset = f.seen.length;
      const params = { ...CALL, requestState: token, _meta: withCapabilities({}),
        ...(action === "re-ask" ? {} : { inputResponses: {
          [key]: action === "accept" ? { action, content: { approved: true } } : { action },
        } }) };
      await capabilityError(await f.post(params));
      expect(f.seen.slice(offset).filter((request) => request.method !== "GET")).toEqual([]);
      expect(f.resumes()).toEqual([]);
      expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);

      const accepted = await f.post(continuation(token, key));
      expect(accepted.status).toBe(200);
      const completed = await accepted.json();
      expect(completed.result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
      const replay = await f.post(continuation(token, key));
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(completed);
      expect(f.resumes()).toHaveLength(1);
      expect(f.seen.filter((request) => request.path === "/studio/v1/runs")).toHaveLength(1);
      expect(f.seen.filter((request) => request.path.endsWith("/cancel"))).toEqual([]);
    });

  it("keeps an invalid requestState invalid without elicitation rather than creating another run", async () => {
    const f = await fixture();
    await invalidState(await f.post({ ...CALL, _meta: withCapabilities({}), requestState: "run-1" }));
    expect(f.seen).toEqual([]);
  });

  it("does not serialize upstream error fields as a locally constructed capability error", async () => {
    const seen: string[] = [];
    const upstream = createServer((req, res) => {
      req.resume(); seen.push(req.url ?? "/");
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "upstream_failure", message: PRIVATE, status: 400,
        data: { requiredCapabilities: { elicitation: { url: {} } }, requestState: PRIVATE },
        stack: PRIVATE, principal: { tenant: PRIVATE },
      } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
    const f = await fixture({ upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE } });
    const response = await f.post({ ...CALL, _meta: withCapabilities({}) });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32603, message: "Upstream operation failed" } });
    expect(seen).toEqual(["/studio/v1/entries/greet"]);
  });
});
