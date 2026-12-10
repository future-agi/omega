import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer } from "@omega/studio";
import type { JsonObject } from "@omega/studio-protocol";
import { listInterrupts, StudioClient } from "@omega/studio-protocol/client";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";
import { roundQuestions } from "./mcp-rounds.js";

const TOKEN = Buffer.alloc(32, 61).toString("base64url");
const PRIVATE = Buffer.alloc(32, 62).toString("base64url");
const REVISION = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const SCHEMA: JsonObject = { type: "object", properties: { name: { type: "string", minLength: 1 } },
  required: ["name"], additionalProperties: false };
const NUMBER_SCHEMA: JsonObject = { type: "object", properties: { count: { type: "integer", minimum: 1 } },
  required: ["count"], additionalProperties: false };
const REFUSAL = "This workflow asked for input in a form this server cannot relay.";
const request = (key = "user_name") => ({ key, message: "What is your name?", mode: "form", requested_schema: SCHEMA });
const relay = (requests: unknown = [request()]) => ({ type: "mcp_elicitation", requests });
const accept = (content: unknown = { name: "Ada" }) => ({ action: "accept", content });
const prefix = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(input: unknown = relay(), schemas: Array<JsonObject | null> = [null]) {
  const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
  const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
  const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
  const branches: AgentWorkflow["nodes"] = schemas.map((schema, index) => ({ id: `question-${index}`, kind: "wait",
    config: { reason: `Ordinary wait ${index}?`, ...(schema === null ? {} : { answerSchema: schema }) } }));
  const workflow: AgentWorkflow = { id: "greet", name: "Relay fixture", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, ...branches, { id: "final", kind: "output" }],
    edges: branches.flatMap((node) => [{ id: `input-${node.id}`, source: "input", target: node.id },
      { id: `${node.id}-final`, source: node.id, target: "final" }]) };
  const store = new InMemoryWorkflowRunStore();
  const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
  cleanups.push(() => studio.close());
  const client = new StudioClient({ baseUrl: `http://${studio.host}:${studio.port}`, token: PRIVATE });
  cleanups.push(async () => {
    for (const run of await store.list()) if (["running", "queued", "waiting"].includes(run.status)) await client.cancel(run.id, "interrupt");
  });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: studio.host, port: studio.port, token: PRIVATE }, studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"], mounts: [mcpMount] });
  cleanups.push(() => front.close(100));
  const call = { name: "greet", arguments: { input }, _meta: META };
  const post = (params: Record<string, unknown> = call) => fetch(`http://127.0.0.1:${front.port}/mcp/greet`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
      "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }), signal: AbortSignal.timeout(5_000),
  });
  return { client, store, call, post };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type RoundResult = { resultType: string; requestState: string;
  inputRequests: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: JsonObject } }> };
async function issued(f: Fixture) {
  const response = await f.post(); expect(response.status).toBe(200);
  const { result } = await response.json() as { result: RoundResult };
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const pending = (await listInterrupts(f.client, { status: "pending" })).interrupts;
  expect(pending.length).toBeGreaterThan(0);
  const runId = pending[0]!.runId, keys = Object.keys(result.inputRequests);
  expect(keys).toEqual([...keys].sort());
  const answer = (inputResponses: Record<string, unknown>) => ({ ...f.call, requestState: result.requestState, inputResponses });
  return { result, pending, runId, keys, answer };
}
type Round = Awaited<ReturnType<typeof issued>>;
async function unresolved(f: Fixture, round: Round) {
  expect((await listInterrupts(f.client, { runId: round.runId, status: "resolved" })).interrupts).toEqual([]);
  expect((await listInterrupts(f.client, { runId: round.runId, status: "pending" })).interrupts.map((row) => row.id).sort())
    .toEqual(round.pending.map((row) => row.id).sort());
  expect((await f.client.getRun(round.runId)).status).toBe("waiting");
}
async function complete(f: Fixture, round: Round, responses: Record<string, unknown>) {
  const response = await f.post(round.answer(responses)); expect(response.status).toBe(200);
  const { result } = await response.json(); expect(result.isError).toBe(false);
  expect((await f.client.getRun(round.runId)).status).toBe("succeeded");
  const resolved = (await listInterrupts(f.client, { runId: round.runId, status: "resolved" })).interrupts;
  expect(resolved).toHaveLength(round.pending.length);
  return { result, resolved };
}

describe("deployment MCP workflow-authored relay elicitation", () => {
  it("relays list messages and schemas under original keys and resolves the wait once", async () => {
    const f = await fixture(relay([request(), { key: "count", message: "How many?", mode: "form", requested_schema: NUMBER_SCHEMA }]));
    const round = await issued(f);
    expect(round.keys).toEqual(["count", "user_name"]);
    expect(round.result.inputRequests).toEqual({
      count: { method: "elicitation/create", params: { mode: "form", message: "How many?", requestedSchema: NUMBER_SCHEMA } },
      user_name: { method: "elicitation/create", params: { mode: "form", message: "What is your name?", requestedSchema: SCHEMA } },
    });
    const responses = { count: accept({ count: 2 }), user_name: accept() };
    const { result, resolved } = await complete(f, round, responses);
    expect(resolved[0]?.resolution).toMatchObject({ decision: "answer", answer: { responses } });
    // The tool result is the workflow's output: the wait step, whose value is what the wait resumed with.
    expect(JSON.parse(result.content[0].text)).toMatchObject({ kind: "wait", resumed: true, value: { responses } });
  });

  it("defaults keyed-object requests to form and ignores extra envelope keys", async () => {
    const f = await fixture({ ...relay({ user_name: { message: "Name please", requestedSchema: SCHEMA } }),
      tool_name: "ignored-tool", mode: "url", requestedSchema: "ignored", extra: { arbitrary: true } });
    const round = await issued(f);
    expect(round.keys).toEqual(["user_name"]);
    expect(round.result.inputRequests.user_name).toEqual({ method: "elicitation/create",
      params: { mode: "form", message: "Name please", requestedSchema: SCHEMA } });
    const responses = { user_name: accept() };
    expect((await complete(f, round, responses)).resolved[0]?.resolution).toMatchObject({ answer: { responses } });
  });

  it.each(["decline", "cancel"])("passes a relay %s through and continues the workflow", async (action) => {
    const f = await fixture(relay([request("first"), request("second")])), round = await issued(f);
    const responses = { first: accept(), second: { action } };
    const { result, resolved } = await complete(f, round, responses);
    expect(resolved[0]?.resolution).toMatchObject({ decision: "answer", answer: { responses } });
    // The tool result is the workflow's output: the wait step, whose value is what the wait resumed with.
    expect(JSON.parse(result.content[0].text)).toMatchObject({ kind: "wait", resumed: true, value: { responses } });
    // A relay negative is data, not a cancelled-run claim: an identical retry replays without resolving again.
    expect((await complete(f, round, responses)).result).toEqual(result);
  });

  it.each([
    ["bad key", [request("bad/key")]],
    ["empty key", [request("")]],
    ["long key", [request("k".repeat(65))]],
    ["duplicate key", [request(), request()]],
    ["bad schema", [{ ...request(), requested_schema: { type: "array" } }]],
    ["nested schema", [{ ...request(), requested_schema: { type: "object", properties: { x: { type: "object" } } } }]],
    ["missing schema", [{ key: "name", message: "Name?", mode: "form" }]],
    ["url mode", [request("valid"), { ...request(), mode: "url", url: "https://example.invalid" }]],
    ["unknown mode", [{ ...request(), mode: "other" }]],
    ["over twenty", Array.from({ length: 21 }, (_, i) => request(`key${i}`))],
    ["empty list", []],
    ["empty object", {}],
    ["null requests", null],
    ["bad request", [null]],
    ["blank message", [{ ...request(), message: " \n " }]],
    ["long message", [{ ...request(), message: "m".repeat(2001) }]],
    ["oversized canonical schema", [{ ...request(), requested_schema: { ...SCHEMA, description: "s".repeat(32_768) } }]],
    ["oversized schema sum", ["first", "second"].map((key) => ({ ...request(key),
      requested_schema: { ...SCHEMA, description: "s".repeat(17_000) } }))],
    // Twenty valid requests whose messages together pass the 16 KiB relayed-text bound of one round.
    ["oversized relayed text", Array.from({ length: 20 }, (_, i) => ({ ...request(`key${i}`), message: "m".repeat(1_000) }))],
    // One schema small in bytes but with more JSON nodes than a continuation can hold twice.
    ["oversized schema structure", [{ ...request(), requested_schema: { type: "object", required: ["pick"],
      properties: { pick: { type: "string", enum: Array.from({ length: 2_100 }, (_, i) => String(i)) } } } }]],
    ["keyed bad schema", { name: { message: "Name?", requestedSchema: { type: "string" } } }],
    ["keyed url", { name: { message: "Name?", mode: "url", requestedSchema: SCHEMA } }],
  ])("rejects %s atomically without forwarding questions or minting continuation state", async (_label, requests) => {
    const f = await fixture(relay(requests)), response = await f.post(); expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ isError: true, content: [{ type: "text", text: REFUSAL }] });
    const pending = (await listInterrupts(f.client, { status: "pending" })).interrupts;
    expect(pending).toHaveLength(1);
    expect((await listInterrupts(f.client, { status: "resolved" })).interrupts).toEqual([]);
    expect((await f.client.getRun(pending[0]!.runId)).status).toBe("waiting");
  });

  it("keeps two parallel relay waits with identical keys separate using interrupt digests", async () => {
    const f = await fixture(relay(), [null, null]), round = await issued(f);
    expect(round.pending).toHaveLength(2);
    expect(round.keys).toEqual(round.pending.map((row) => `${prefix(row.id)}/user_name`).sort());
    const responses = Object.fromEntries(round.pending.map((row) => [`${prefix(row.id)}/user_name`, accept({ name: row.nodeId })]));
    const { resolved } = await complete(f, round, responses);
    for (const row of resolved) expect(row.resolution).toMatchObject({ decision: "answer",
      answer: { responses: { user_name: accept({ name: row.nodeId }) } } });
  });

  it("keeps a snapshotted relay key stable when a second pending wait appears", async () => {
    const f = await fixture(relay(), [null, null]), round = await issued(f), run = await f.client.getRun(round.runId);
    const invalid = () => new Error("Invalid round");
    const snapshot = roundQuestions(run, [round.pending[0]!], invalid)!;
    expect(snapshot.map((question) => question.key)).toEqual(["user_name"]);
    expect(snapshot[0]).toMatchObject({ key: "user_name", relayKey: "user_name", interruptIds: [round.pending[0]!.id] });
    const revalidated = roundQuestions(run, round.pending, invalid, Infinity, snapshot)!;
    expect(revalidated.find((question) => question.key === "user_name")).toEqual(snapshot[0]);
    expect(revalidated.map((question) => question.key).sort()).toEqual(["user_name", `${prefix(round.pending[1]!.id)}/user_name`].sort());
    await unresolved(f, round);
  });

  it("never reads inherited relay markers, request fields or schema types", async () => {
    const f = await fixture(), round = await issued(f), run = await f.client.getRun(round.runId), wait = round.pending[0]!;
    const invalid = () => new Error("Invalid round");
    for (const input of [Object.assign(Object.create({ type: "mcp_elicitation" }), { requests: [request()] }),
      Object.assign(Object.create({ requests: [request()] }), { type: "mcp_elicitation" })]) {
      const questions = roundQuestions(run, [{ ...wait, input }], invalid)!;
      expect(questions[0]?.key).toMatch(/^question-[a-f0-9]{16}$/);
    }
    for (const item of [Object.assign(Object.create({ message: "Inherited?" }), { key: "name", requested_schema: SCHEMA }),
      { ...request(), requested_schema: Object.assign(Object.create({ type: "object" }), { properties: { name: { type: "string" } } }) }]) {
      expect(() => roundQuestions(run, [{ ...wait, input: { type: "mcp_elicitation", requests: [item] } }], invalid)).toThrow(REFUSAL);
    }
    await unresolved(f, round);
  });

  it("re-asks the same complete round when a relay answer is missing", async () => {
    const f = await fixture(relay([request("first"), request("second")])), round = await issued(f);
    for (const responses of [{}, { first: accept() }, { unasked: { action: "cancel" } }]) {
      const response = await f.post(round.answer(responses)); expect(response.status).toBe(200);
      expect((await response.json()).result).toEqual(round.result); await unresolved(f, round);
    }
    await complete(f, round, { first: accept(), second: accept(), unasked: { action: "cancel" }, ignored: null });
  });

  it("validates every accept before the claim and leaves invalid content retryable", async () => {
    const f = await fixture(relay([request("first"), request("second")])), round = await issued(f);
    for (const invalid of [accept({ name: 42 }), accept({}), accept({ name: "" }), accept({ name: "Ada", extra: true })]) {
      const response = await f.post(round.answer({ first: { action: "cancel" }, second: invalid }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
      await unresolved(f, round);
    }
    await complete(f, round, { first: accept(), second: accept() });
  });

  it("deduplicates concurrent complete submissions and resolves each relay wait only once", async () => {
    const f = await fixture(relay([request("first"), request("second")])), round = await issued(f);
    const params = round.answer({ first: accept(), second: accept() });
    const [a, b] = await Promise.all([f.post(params), f.post(params)]);
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    const body = await a.json(); expect(body.result.isError).toBe(false); expect(await b.json()).toEqual(body);
    expect((await listInterrupts(f.client, { runId: round.runId, status: "resolved" })).interrupts).toHaveLength(1);
  });

  it("treats prototype-named request keys as own data in both directions", async () => {
    const requests = Object.fromEntries(["__proto__", "constructor", "toString"].map((key) => [key,
      { message: `Answer ${key}`, requestedSchema: SCHEMA }]));
    const f = await fixture(relay(requests)), round = await issued(f);
    expect(round.keys).toEqual(Object.keys(requests).sort());
    const responses = Object.fromEntries(round.keys.map((key) => [key, accept({ name: key })]));
    expect((await complete(f, round, responses)).resolved[0]?.resolution).toMatchObject({ answer: { responses } });
  });

  it.each(["schema", "no marker", "no requests"])("leaves an ordinary wait unchanged with %s", async (kind) => {
    const input = kind === "schema" ? relay() : kind === "no marker" ? { requests: [request()] } : { type: "mcp_elicitation" };
    const f = await fixture(input, [kind === "schema" ? SCHEMA : null]), round = await issued(f);
    expect(round.keys).toHaveLength(1); expect(round.keys[0]).toMatch(/^question-[a-f0-9]{16}$/);
    expect(round.result.inputRequests[round.keys[0]!]!.params.message).toBe("Ordinary wait 0?");
    const content = kind === "schema" ? { name: "Ada" } : { response: "ordinary" };
    const { resolved } = await complete(f, round, { [round.keys[0]!]: accept(content) });
    expect(resolved[0]?.resolution).toMatchObject({ decision: "answer", answer: kind === "schema" ? content : "ordinary" });
  });

  it("preserves ordinary question keys and semantics in a mixed relay/form round", async () => {
    const f = await fixture(relay(), [null, SCHEMA]), round = await issued(f);
    const relayWait = round.pending.find((row) => row.answerSchema === null)!;
    const relayKey = `${prefix(relayWait.id)}/user_name`, ordinary = round.keys.find((key) => key !== relayKey)!;
    expect(ordinary).toMatch(/^question-[a-f0-9]{16}$/);
    const { resolved } = await complete(f, round, { [relayKey]: { action: "cancel" }, [ordinary]: accept() });
    expect(resolved.find((row) => row.id === relayWait.id)?.resolution).toMatchObject({ answer: { responses: { user_name: { action: "cancel" } } } });
    expect(resolved.find((row) => row.id !== relayWait.id)?.resolution).toMatchObject({ answer: { name: "Ada" } });
  });

  it.each(["decline", "cancel"])("an ordinary %s still terminates a mixed round without resolving anything", async (action) => {
    const f = await fixture(relay(), [null, SCHEMA]), round = await issued(f);
    const responses = Object.fromEntries(round.keys.map((key) => [key, key.includes("/") ? accept() : { action }]));
    const response = await f.post(round.answer(responses)); expect(response.status).toBe(200);
    expect(JSON.parse((await response.json()).result.content[0].text)).toEqual({
      status: action === "cancel" ? "cancelled" : "declined", runId: round.runId });
    expect((await f.client.getRun(round.runId)).status).toBe("cancelled");
    expect((await listInterrupts(f.client, { runId: round.runId, status: "resolved" })).interrupts).toEqual([]);
  });
});
