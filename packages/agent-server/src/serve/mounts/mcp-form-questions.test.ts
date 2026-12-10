import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer } from "@omega/studio";
import type { JsonObject } from "@omega/studio-protocol";
import { listInterrupts, StudioClient, type StudioInterrupt } from "@omega/studio-protocol/client";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";
import { createMcpContinuationStore } from "./mcp-continuation.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const REVISION = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const CALL = { name: "greet", arguments: { input: "start" }, _meta: META };
const HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" };
const RUN = "/studio/v1/runs/run-1";
const SCHEMA: JsonObject = { type: "object", properties: {
  region: { type: "string", enum: ["west", "east"], title: "Region", description: "Deployment region", default: "west" },
  replicas: { type: "integer", minimum: 1, maximum: 10 },
  weight: { type: "number", minimum: 0, maximum: 1 },
  enabled: { type: "boolean" }, label: { type: "string", minLength: 1, maxLength: 4 },
}, required: ["region", "replicas", "enabled"], additionalProperties: false };
const VALID = { region: "west", replicas: 3, enabled: false };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
function waiting(checkpointId = "cp-1") {
  return { id: "run-1", entryId: "greet", status: "waiting", lastCheckpointId: checkpointId, output: PRIVATE,
    checkpoints: [{ id: checkpointId, phase: "waiting", nextNodeIds: ["question"] }] };
}
function interrupt(answerSchema: JsonObject | null = null): StudioInterrupt {
  return { id: "interrupt-1", runId: "run-1", threadId: null, entryId: "greet", workflowId: "greet", kind: "wait",
    nodeId: "question", label: null, key: "question", checkpointId: "cp-1", reason: "Where should we deploy?",
    input: PRIVATE, answerSchema, breakpoint: null, decisions: ["answer"], status: "pending",
    createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z", expiresAt: null, resolution: null };
}
async function fixture(schema: JsonObject | null = null, options: Partial<Pick<FrontServerOptions, "auth" | "upstream">> = {}) {
  const seen: Array<{ method: string; path: string; body: unknown; prefer?: string }> = [];
  const state = { run: waiting() as Record<string, unknown>, interrupts: [interrupt(schema)],
    next: { id: "run-1", status: "succeeded", output: "done" } as Record<string, unknown>,
    nextInterrupts: [] as StudioInterrupt[], failResolve: false, beforeResolve: async () => {} };
  const upstream = createServer((req, res) => { void (async () => {
    let text = ""; for await (const chunk of req) text += String(chunk);
    const path = req.url ?? "/", method = req.method ?? "GET";
    seen.push({ method, path, body: text ? JSON.parse(text) : null, prefer: req.headers.prefer });
    const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (path === "/studio/v1/entries") return reply(200, { entries: ["greet", "other"].map((id) => ({ id, status: "ready", runnable: true })) });
    if (path.startsWith("/studio/v1/entries/")) return reply(200, { id: path.split("/").at(-1), status: "ready", runnable: true });
    if (path === "/studio/v1/runs" && method === "POST") return reply(202, { id: "run-1", status: "running" });
    if ([RUN, `${RUN}/join`].includes(path)) return reply(200, state.run);
    if (path.startsWith("/studio/v1/interrupts?")) {
      expect(new URL(path, "http://fixture").searchParams.get("runId")).toBe("run-1");
      return reply(200, { interrupts: state.interrupts, pending: state.interrupts.length, lastEventId: null });
    }
    if (path.endsWith("/resolve") && method === "POST") {
      await state.beforeResolve();
      if (state.failResolve) return reply(500, { error: { code: "unknown", message: PRIVATE } });
      state.run = state.next; state.interrupts = state.nextInterrupts;
      return reply(202, { run: state.run });
    }
    if (path === `${RUN}/cancel` && method === "POST") {
      state.run = { id: "run-1", status: "cancelled", output: null }; return reply(200, state.run);
    }
    reply(404, { error: { code: "not_found", message: PRIVATE } });
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => false, health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"], mounts: [mcpMount], ...options });
  cleanups.push(() => front.close(100));
  const post = (params: Record<string, unknown> = CALL, path = "/mcp/greet") => fetch(`http://127.0.0.1:${front.port}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...HEADERS, "Mcp-Name": String(params.name) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
  return { state, seen, post, resolves: () => seen.filter((item) => item.path.endsWith("/resolve")) };
}
async function issued(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await f.post(); expect(response.status).toBe(200);
  const { result } = await response.json(); expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const key = Object.keys(result.inputRequests)[0]!;
  const answer = (content: unknown) => ({ ...CALL, requestState: result.requestState, inputResponses: { [key]: { action: "accept", content } } });
  return { result, key, answer };
}
async function invalidState(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
}

// Vendor target: langsmith-server-mcp-elicitation.md, lines 109-250. Native contract: StudioInterrupt.kind=wait/answerSchema.
describe("deployment MCP text and schema-form questions", () => {
  it.each(["/mcp", "/mcp/greet"])("asks a native text wait and resumes with its scalar answer on %s", async (path) => {
    const f = await fixture();
    const response = await f.post(CALL, path), { result } = await response.json();
    expect(result.inputRequests[Object.keys(result.inputRequests)[0]!]).toEqual({ method: "elicitation/create", params: {
      message: "Where should we deploy?", mode: "form", requestedSchema: { type: "object",
        properties: { response: { type: "string" } }, required: ["response"], additionalProperties: false } } });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    const completed = await f.post({ ...CALL, requestState: result.requestState,
      inputResponses: { [Object.keys(result.inputRequests)[0]!]: { action: "accept", content: { response: "west" } } } }, path);
    expect(completed.status).toBe(200); expect((await completed.json()).result.isError).toBe(false);
    expect(f.resolves()).toEqual([expect.objectContaining({ method: "POST", path: "/studio/v1/interrupts/interrupt-1/resolve",
      prefer: "respond-async", body: { decision: "answer", answer: "west" } })]);
    expect(f.seen.some((item) => item.path.endsWith("/resume"))).toBe(false);
  });

  it.each([
    { schema: { type: "string", enum: ["west", "east"] }, value: "east" },
    { schema: { type: "number", minimum: 0, maximum: 1 }, value: 0.5 },
    { schema: { type: "boolean" }, value: false },
  ])("wraps a primitive schema $schema and unwraps its accepted value", async ({ schema, value }) => {
    const f = await fixture(schema as JsonObject), round = await issued(f);
    expect(round.result.inputRequests[round.key].params.requestedSchema.properties.response).toEqual(schema);
    expect((await f.post(round.answer({ response: value }))).status).toBe(200);
    expect(f.resolves()[0]?.body).toEqual({ decision: "answer", answer: value });
  });

  it("preserves flat schema annotations, required fields, optional omission and falsy values", async () => {
    const f = await fixture(SCHEMA), round = await issued(f);
    expect(round.result.inputRequests[round.key].params.requestedSchema).toEqual(SCHEMA);
    expect((await f.post(round.answer(VALID))).status).toBe(200);
    expect(f.resolves()[0]?.body).toEqual({ decision: "answer", answer: VALID });
  });

  it.each([null, [], {}, { ...VALID, region: "north" }, { ...VALID, region: 1 }, { ...VALID, replicas: "3" },
    { ...VALID, replicas: 1.5 }, { ...VALID, replicas: 0 }, { ...VALID, replicas: 11 }, { ...VALID, enabled: "false" },
    { ...VALID, enabled: null }, { ...VALID, weight: -0.1 }, { ...VALID, weight: 1.1 },
    { ...VALID, label: "" }, { ...VALID, label: "12345" }, { ...VALID, extra: true }])(
    "rejects content %# before claiming state, then accepts a corrected answer", async (content) => {
      const f = await fixture(SCHEMA), round = await issued(f), offset = f.seen.length;
      const refused = await f.post(round.answer(content)); expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
      expect(f.seen.slice(offset).filter((item) => item.method === "POST")).toEqual([]);
      expect((await f.post(round.answer(VALID))).status).toBe(200); expect(f.resolves()).toHaveLength(1);
    });

  it.each([{}, { action: "accept" }, { action: "accept", content: { response: 4 } },
    { action: "accept", content: { response: "west", extra: true } }, { action: "accept", content: { response: "west" }, extra: true },
    { action: "unknown" }, { action: "decline", content: {} }])("rejects malformed text answer envelope %# without consuming state", async (answer) => {
    const f = await fixture(), round = await issued(f);
    const response = await f.post({ ...CALL, requestState: round.result.requestState, inputResponses: { [round.key]: answer } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
    expect(f.resolves()).toEqual([]); expect((await f.post(round.answer({ response: "" }))).status).toBe(200);
  });

  it("treats prototype-named properties as own form data, including required keys", async () => {
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"boolean"}},"required":["__proto__","constructor"],"additionalProperties":false}');
    const f = await fixture(schema), round = await issued(f);
    expect((await f.post(round.answer({}))).status).toBe(400);
    const content = JSON.parse('{"__proto__":"answer","constructor":false}');
    expect((await f.post(round.answer(content))).status).toBe(200);
    expect(f.resolves()[0]?.body).toEqual({ decision: "answer", answer: content });
  });

  it("honors omitted required and additionalProperties rather than inventing constraints or defaults", async () => {
    const schema: JsonObject = { type: "object", properties: { name: { type: "string", default: "Ada" } } };
    const f = await fixture(schema), round = await issued(f);
    expect((await f.post(round.answer({ extra: true }))).status).toBe(200);
    expect(f.resolves()[0]?.body).toEqual({ decision: "answer", answer: { extra: true } });
  });

  it("counts Unicode code points for string bounds and allows numeric boundary values", async () => {
    const f = await fixture(SCHEMA), round = await issued(f);
    const content = { ...VALID, replicas: 1, weight: 0, label: "😀😀😀😀" };
    expect((await f.post(round.answer(content))).status).toBe(200);
    expect(f.resolves()[0]?.body).toEqual({ decision: "answer", answer: content });
  });

  it("re-asks the same form/state for missing answers, ignores unsolicited keys and replays only once", async () => {
    const f = await fixture(SCHEMA), round = await issued(f);
    for (const inputResponses of [undefined, {}, { other: { action: "cancel" } }]) {
      const response = await f.post({ ...CALL, requestState: round.result.requestState,
        ...(inputResponses === undefined ? {} : { inputResponses }) });
      expect((await response.json()).result).toEqual(round.result);
    }
    const params = round.answer(VALID);
    const first = await f.post({ ...params, inputResponses: { ...params.inputResponses, ignored: null } });
    const completed = await first.json(); expect(completed.result.isError).toBe(false);
    expect(await (await f.post(params)).json()).toEqual(completed);
    await invalidState(await f.post(round.answer({ ...VALID, replicas: 4 })));
    expect(f.resolves()).toHaveLength(1);
  });

  it("binds the original form across later rounds and replays the earlier outcome", async () => {
    const f = await fixture(), round = await issued(f);
    f.state.next = waiting("cp-2"); f.state.nextInterrupts = [{ ...interrupt(SCHEMA), id: "interrupt-2", checkpointId: "cp-2" }];
    const second = (await (await f.post(round.answer({ response: "west" }))).json()).result;
    expect(second.resultType).toBe("input_required"); expect(second.requestState).not.toBe(round.result.requestState);
    f.state.next = { id: "run-1", status: "succeeded", output: "done" }; f.state.nextInterrupts = [];
    expect((await f.post({ ...CALL, requestState: second.requestState, inputResponses: { [Object.keys(second.inputRequests)[0]!]: { action: "accept", content: VALID } } })).status).toBe(200);
    expect((await (await f.post(round.answer({ response: "west" }))).json()).result).toEqual(second);
    expect(f.resolves()).toHaveLength(2);
  });

  it.each(["decline", "cancel"])("keeps the shipped %s cancellation contract for a form", async (action) => {
    const f = await fixture(SCHEMA), round = await issued(f);
    const params = { ...CALL, requestState: round.result.requestState, inputResponses: { [round.key]: { action } } };
    const response = await f.post(params); expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ resultType: "complete", isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: action === "decline" ? "declined" : "cancelled", runId: "run-1" }) }] });
    await invalidState(await f.post(params)); expect(f.resolves()).toEqual([]);
    expect(f.seen.filter((item) => item.path.endsWith("/cancel"))).toHaveLength(1);
  });

  it.each([{}, { elicitation: { url: {} } }])("keeps pause-time capability diagnostics for %j and preserves recovery state", async (capabilities) => {
    const f = await fixture(SCHEMA), round = await issued(f);
    for (const params of [CALL, round.answer(VALID)]) {
      const response = await f.post({ ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": capabilities } });
      expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ error: { code: -32021,
        message: "This tool asks for human input and needs form elicitation.", data: { requiredCapabilities: { elicitation: { form: {} } } } } });
    }
    expect(f.resolves()).toEqual([]);
    expect((await f.post(round.answer(VALID))).status).toBe(200);
  });

  it.each(["checkpoint", "interrupt", "schema", "node", "run", "entry", "status"])("refuses stale %s before any decision write", async (change) => {
    const f = await fixture(SCHEMA), round = await issued(f);
    if (change === "checkpoint") f.state.run = waiting("later");
    else f.state.interrupts = [{ ...interrupt(SCHEMA), ...(change === "interrupt" ? { id: "other" } : change === "schema" ? { answerSchema: { type: "string" } } :
      change === "node" ? { nodeId: "other" } : change === "run" ? { runId: "other" } : change === "entry" ? { entryId: "other" } : { status: "resolved" as const }) }];
    await invalidState(await f.post({ ...CALL, requestState: round.result.requestState }));
    await invalidState(await f.post(round.answer(VALID))); expect(f.resolves()).toEqual([]);
  });

  it("preserves tool/path/argument/context binding and rejects answers without requestState", async () => {
    const f = await fixture(), round = await issued(f), params = round.answer({ response: "west" });
    expect((await f.post(params, "/mcp/other")).status).toBe(400);
    for (const change of [{ name: "other" }, { arguments: { input: "changed" } }, { context: {} }, { requestState: "run-1" }]) {
      await invalidState(await f.post({ ...params, ...change }, "/mcp"));
    }
    await invalidState(await f.post({ ...CALL, inputResponses: params.inputResponses }));
    expect(f.resolves()).toEqual([]); expect((await f.post(params)).status).toBe(200);
  });

  it.each(["runs:read", "runs:update"] as const)("requires fresh %s authorization", async (permission) => {
    let denied = false;
    const f = await fixture(SCHEMA, { auth: { [permission]: () => denied ? { allow: false, status: 403, reason: PRIVATE } : { allow: true } } });
    const round = await issued(f); denied = true;
    const response = await f.post(round.answer(VALID)); expect(await response.clone().text()).not.toContain(PRIVATE);
    await invalidState(response); expect(f.resolves()).toEqual([]);
  });

  it("does not retry an uncertain interrupt resolution", async () => {
    const f = await fixture(SCHEMA), round = await issued(f); f.state.failResolve = true;
    await invalidState(await f.post(round.answer(VALID))); f.state.failResolve = false;
    await invalidState(await f.post(round.answer(VALID))); expect(f.resolves()).toHaveLength(1);
  });

  it("shares one in-flight resolution between duplicate answers", async () => {
    const f = await fixture(SCHEMA), round = await issued(f);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), ready = new Promise<void>((resolve) => { entered = resolve; });
    f.state.beforeResolve = async () => { entered(); await gate; };
    const first = f.post(round.answer(VALID));
    await Promise.race([ready, first.then(() => { throw new Error("Response preceded resolution"); })]);
    const second = f.post(round.answer(VALID));
    try { await invalidState(await f.post(round.answer({ ...VALID, replicas: 4 }))); } finally { release(); }
    expect(await (await first).json()).toEqual(await (await second).json()); expect(f.resolves()).toHaveLength(1);
  });

  it("rechecks the existing absolute lifetime before the interrupt write", async () => {
    const now = performance.now(), clock = vi.spyOn(performance, "now").mockReturnValue(now); let expire = false;
    const f = await fixture(SCHEMA, { auth: { "runs:update": () => { if (expire) clock.mockReturnValue(now + 86_400_001); return { allow: true }; } } });
    const round = await issued(f); expire = true;
    await invalidState(await f.post(round.answer(VALID))); expect(f.resolves()).toEqual([]);
  });

  it.each([
    { type: "object", properties: { nested: { type: "object", properties: { a: { type: "string" } } } } },
    { type: "object", properties: {} }, { type: "object", properties: { a: { type: "string" } }, required: ["missing"] },
    { type: "string", pattern: "secret" }, { type: "string", format: "email" }, { type: "array", items: { type: "string" } },
    { type: ["string"] }, { type: ["number"] }, { type: ["string", "null"] },
    { $ref: "https://example.invalid/schema" }, { type: "string", enum: [] }, { type: "string", enum: ["same", "same"] },
    { type: "string", minLength: -1 }, { type: "string", minLength: 4, maxLength: 1 }, { type: "string", default: 3 },
    { type: "number", minimum: "1" }, { type: "number", minimum: 10, maximum: 1 }, { type: "number", multipleOf: 2 },
    { type: "object", properties: { a: { type: "string" } }, required: ["a", "a"] },
    { type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "string" } },
    { type: "object", properties: { a: { type: "string" } }, minProperties: 1 },
    { type: "object", properties: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}`, { type: "string" }])) },
  ])("leaves an unsupported schema %# on today's non-success path without state or writes", async (schema) => {
    const f = await fixture(schema as JsonObject), response = await f.post(); expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: '{"status":"waiting"}' }], isError: true });
    expect(f.resolves()).toEqual([]);
  });

  it.each(["multiple", "breakpoint", "tool", "approval"])("does not reinterpret a %s pause as a form", async (kind) => {
    const f = await fixture(SCHEMA);
    f.state.interrupts = kind === "multiple" ? [interrupt(SCHEMA), { ...interrupt(SCHEMA), id: "another" }] :
      [{ ...interrupt(SCHEMA), kind: kind as StudioInterrupt["kind"] }];
    const response = await f.post(); expect(response.status).toBe(200);
    const { result } = await response.json(); expect(result.isError).toBe(true); expect(result.requestState).toBeUndefined();
  });

  it.each([null, true, [], {}, { interruptId: "i", nodeId: "n", message: "Q", scalar: false, requestedSchema: null }])(
    "refuses malformed stored question %#", (form) => {
      const store = createMcpContinuationStore({ capacity: 2, ttlMs: 100 });
      expect(() => store.mint({ caller: "fixture", tool: "greet", arguments: {}, context: null, runId: "run-1", checkpointId: "cp-1",
        form: form as never })).toThrow();
    });

  it("stores immutable question data without changing the continuation's caller scope", () => {
    const store = createMcpContinuationStore({ capacity: 2, ttlMs: 100 });
    const scope = { caller: "fixture", tool: "greet", arguments: { input: "start" }, context: null };
    const form = { interruptId: "interrupt-1", nodeId: "question", message: "Question", scalar: false, requestedSchema: SCHEMA };
    const token = store.mint({ ...scope, runId: "run-1", checkpointId: "cp-1", form });
    const saved = store.resolve(token, scope);
    expect(saved.form).toEqual(form); expect(saved.form).not.toBe(form); expect(Object.isFrozen(saved.form?.requestedSchema)).toBe(true);
    expect(() => store.mint({ ...scope, runId: "run-1", checkpointId: "cp-1", form: { ...form, message: "Changed" } })).toThrow();
    store.close(); expect(() => store.resolve(token, scope)).toThrow();
  });

  it("answers an actual Studio wait workflow using its declared schema and recorded interrupt", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const workflow: AgentWorkflow = { id: "greet", name: "Form fixture", entryNodeIds: ["question"], outputNodeId: "final",
      nodes: [{ id: "question", kind: "wait", config: { reason: "Where should we deploy?", answerSchema: SCHEMA } }, { id: "final", kind: "output" }],
      edges: [{ id: "question-final", source: "question", target: "final" }] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const f = await fixture(null, { upstream: { host: studio.host, port: studio.port, token: PRIVATE } }), round = await issued(f);
    const before = await store.list(); expect(before).toHaveLength(1); expect(before[0]?.status).toBe("waiting");
    expect(round.result.inputRequests[round.key].params.requestedSchema).toEqual(SCHEMA);
    const response = await f.post(round.answer(VALID)); expect(response.status).toBe(200); expect((await response.json()).result.isError).toBe(false);
    const after = await store.list(); expect(after).toHaveLength(1); expect(after[0]?.id).toBe(before[0]?.id); expect(after[0]?.status).toBe("succeeded");
    const client = new StudioClient({ baseUrl: `http://${studio.host}:${studio.port}`, token: PRIVATE });
    const resolved = await listInterrupts(client, { runId: before[0]!.id, status: "resolved" });
    expect(resolved.interrupts).toEqual([expect.objectContaining({ kind: "wait", resolution: expect.objectContaining({ decision: "answer", answer: VALID }) })]);
    expect(f.seen).toEqual([]);
  });
});
