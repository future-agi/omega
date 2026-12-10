import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalJson, defineTool, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type AgentWorkflow, type Sandbox,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { startStudioServer, studioRuntimeHooks } from "@omega/studio";
import type { JsonObject } from "@omega/studio-protocol";
import { listInterrupts, StudioClient } from "@omega/studio-protocol/client";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";

const TOKEN = Buffer.alloc(32, 51).toString("base64url");
const PRIVATE = Buffer.alloc(32, 52).toString("base64url");
const REVISION = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const CALL = { name: "greet", arguments: { input: "start" }, _meta: META };
const TEXT_SCHEMA: JsonObject = { type: "object", properties: { response: { type: "string" } },
  required: ["response"], additionalProperties: false };
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 16);
const waitKey = (message: string, scalar = true) => `question-${digest({ message, requestedSchema: TEXT_SCHEMA, scalar })}`;
const reviewKey = (callId: string, args: JsonObject) => `review-${digest({ toolName: "write_file", callId, args })}`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type FixtureOptions = { kind?: "wait" | "tool"; questions?: string[]; answerSchemas?: JsonObject[] };
async function fixture({ kind = "wait", questions = ["Which region?", "Which label?"], answerSchemas }: FixtureOptions = {}) {
  const calls: JsonObject[] = [], proposed = questions.map(() => ({ content: "original" }));
  const providers = new ProviderRegistry();
  const agents: AgentSpec[] = questions.map((_question, index) => {
    const model = functionModel({ id: `parallel-question-model-${index}`, respond: (request) => {
      const result = request.messages.find((message) => message.role === "tool");
      return result === undefined
        ? { content: "", toolCalls: [{ id: `write-${index}`, name: "write_file", arguments: proposed[index]! }] }
        : { content: "Recorded the decision." };
    } });
    providers.register(model);
    return { id: `agent-${index}`, name: `Branch ${index}`, model: model.id,
      instructions: "Call write_file once, then finish.", tools: ["write_file"], sandbox: { mode: "none" } };
  });
  const writeFile = defineTool({ name: "write_file", description: "Record arguments in memory only.",
    inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"], additionalProperties: false },
    annotations: { destructive: true, readOnly: false, risk: "high", approval: { mode: "on-risk", reason: "Review this write." } },
    async execute(args) {
      const { callId: _callId, ...ran } = args as JsonObject;
      calls.push(JSON.parse(JSON.stringify(ran)) as JsonObject);
      return { recorded: true };
    } });
  const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
  const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
  const runtime = new OmegaRuntime({ autoTracing: false, providers, tools: new ToolRegistry().register(writeFile),
    sandboxFactory: () => sandbox, ...studioRuntimeHooks() });
  const branches: AgentWorkflow["nodes"] = questions.map((reason, index) => kind === "wait"
    ? { id: `branch-${index}`, kind: "wait", config: { reason, answerSchema: answerSchemas?.[index] ?? { type: "string" } } }
    : { id: `branch-${index}`, kind: "agent", config: { agentId: agents[index]!.id } });
  const workflow: AgentWorkflow = { id: "greet", name: "Parallel questions fixture", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, ...branches, { id: "final", kind: "output" }],
    edges: branches.flatMap((node) => [
      { id: `input-${node.id}`, source: "input", target: node.id },
      { id: `${node.id}-final`, source: node.id, target: "final" },
    ]) };
  const store = new InMemoryWorkflowRunStore();
  const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime, agents },
    definition: Object.assign({}, workflow, { tools: [writeFile] }) }, store, token: PRIVATE, port: 0 });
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
  const post = (params: Record<string, unknown> = CALL) => fetch(`http://127.0.0.1:${front.port}/mcp/greet`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
      "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }), signal: AbortSignal.timeout(5_000),
  });
  return { client, store, calls, proposed, post };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type RoundResult = { resultType: string; requestState: string;
  inputRequests: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: JsonObject } }> };
async function issued(f: Fixture) {
  // A run whose tool call waits is still executing and not yet in the run store; Studio's interrupts name it.
  const before = new Set((await listInterrupts(f.client, { status: "pending" })).interrupts.map((row) => row.runId));
  const response = await f.post();
  expect(response.status).toBe(200);
  const { result } = await response.json() as { result: RoundResult };
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const runs = [...new Set((await listInterrupts(f.client, { status: "pending" })).interrupts.map((row) => row.runId))]
    .filter((id) => !before.has(id));
  expect(runs).toHaveLength(1);
  const runId = runs[0]!, keys = Object.keys(result.inputRequests);
  expect(keys).toEqual([...keys].sort());
  const pending = (await listInterrupts(f.client, { status: "pending", runId })).interrupts;
  const responses = () => Object.fromEntries(keys.map((key) => [key, { action: "accept",
    content: key.startsWith("review-") ? { decision: "approve" } : { response: `answer:${key}` } }]));
  const answer = (inputResponses: Record<string, unknown> = responses()) => ({ ...CALL, requestState: result.requestState, inputResponses });
  return { result, keys, runId, pending, responses, answer };
}
type Round = Awaited<ReturnType<typeof issued>>;
async function complete(f: Fixture, round: Round, params = round.answer()) {
  const response = await f.post(params);
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.isError).toBe(false);
  expect((await f.client.getRun(round.runId)).status).toBe("succeeded");
  return result;
}
async function unresolved(f: Fixture, round: Round) {
  expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toEqual([]);
  expect((await listInterrupts(f.client, { status: "pending", runId: round.runId })).interrupts.map((row) => row.id).sort())
    .toEqual(round.pending.map((row) => row.id).sort());
  expect(f.calls).toEqual([]);
}

// Real Studio, runtime approval registry, parallel workflow nodes, and in-memory side effects only.
describe("deployment MCP parallel question rounds", () => {
  it("asks two parallel waits under their content keys and answers both in one round", async () => {
    const f = await fixture(), round = await issued(f);
    expect(round.pending).toHaveLength(2);
    expect(round.keys).toEqual([waitKey("Which region?"), waitKey("Which label?")].sort());
    for (const message of ["Which region?", "Which label?"]) expect(round.result.inputRequests[waitKey(message)]).toEqual({
      method: "elicitation/create", params: { mode: "form", message, requestedSchema: TEXT_SCHEMA } });
    await complete(f, round);
    const resolved = (await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts;
    expect(resolved).toHaveLength(2);
    for (const row of resolved) expect(row.resolution).toMatchObject({ decision: "answer", answer: `answer:${waitKey(row.reason)}` });
  });

  it("asks the same text separately when one wait takes a bare string and the other a response object", async () => {
    const f = await fixture({ questions: ["Which region?", "Which region?"], answerSchemas: [{ type: "string" }, TEXT_SCHEMA] });
    const round = await issued(f);
    expect(round.keys).toEqual([waitKey("Which region?", true), waitKey("Which region?", false)].sort());
    await complete(f, round);
    const resolved = (await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts;
    const answers = resolved.map((row) => row.resolution?.answer);
    expect(answers).toEqual(expect.arrayContaining([`answer:${waitKey("Which region?", true)}`, { response: `answer:${waitKey("Which region?", false)}` }]));
  });

  it("shares one key and one answer across two waits asking the same question", async () => {
    const f = await fixture({ questions: ["Which region?", "Which region?"] }), round = await issued(f);
    expect(round.pending).toHaveLength(2);
    expect(round.keys).toEqual([waitKey("Which region?")]);
    await complete(f, round);
    const resolved = (await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts;
    expect(resolved).toHaveLength(2);
    expect(new Set(resolved.map((row) => row.nodeId)).size).toBe(2);
    for (const row of resolved) expect(row.resolution).toMatchObject({ decision: "answer", answer: `answer:${round.keys[0]}` });
  });

  it("keeps content keys stable when the call starts again on a fresh run", async () => {
    const f = await fixture(), first = await issued(f), second = await issued(f);
    expect(first.runId).not.toBe(second.runId);
    expect(first.result.requestState).not.toBe(second.result.requestState);
    expect(first.keys).toEqual(second.keys);
    expect(first.keys).toEqual([waitKey("Which region?"), waitKey("Which label?")].sort());
    await complete(f, first); await complete(f, second);
  });

  it("changes the content key when the wait question changes", async () => {
    const first = await fixture({ questions: ["Which region?"] }), second = await fixture({ questions: ["Which label?"] });
    const a = await issued(first), b = await issued(second);
    expect(a.keys).toEqual([waitKey("Which region?")]);
    expect(b.keys).toEqual([waitKey("Which label?")]);
    expect(a.keys).not.toEqual(b.keys);
    await complete(first, a); await complete(second, b);
  });

  it("gives parallel approvals for the same tool and arguments two separate call keys", async () => {
    const f = await fixture({ kind: "tool" }), round = await issued(f);
    expect(round.pending).toHaveLength(2);
    expect(round.pending.every((row) => row.kind === "tool" && row.tool?.toolName === "write_file")).toBe(true);
    expect(round.keys).toEqual([reviewKey("write-0", f.proposed[0]!), reviewKey("write-1", f.proposed[1]!)].sort());
    expect(f.calls).toEqual([]);
    await complete(f, round);
    expect(f.calls).toEqual([{ content: "original" }, { content: "original" }]);
    expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toHaveLength(2);
  });

  it("changes the review key for changed arguments with the same tool and call id", async () => {
    const f = await fixture({ kind: "tool", questions: ["Review?"] }), first = await issued(f);
    expect(first.keys).toEqual([reviewKey("write-0", { content: "original" })]);
    await complete(f, first);
    f.proposed[0] = { content: "changed" };
    const second = await issued(f);
    expect(second.keys).toEqual([reviewKey("write-0", { content: "changed" })]);
    expect(second.keys).not.toEqual(first.keys);
    await complete(f, second);
    expect(f.calls).toEqual([{ content: "original" }, { content: "changed" }]);
  });

  it("re-asks the complete round with the same requestState when one answer is missing", async () => {
    const f = await fixture(), round = await issued(f);
    expect(round.keys).toHaveLength(2);
    const partial = { [round.keys[0]!]: round.responses()[round.keys[0]!] };
    for (const inputResponses of [partial, {}, { unasked: { action: "cancel" } }]) {
      const response = await f.post(round.answer(inputResponses));
      expect(response.status).toBe(200);
      expect((await response.json()).result).toEqual(round.result);
      await unresolved(f, round);
    }
    await complete(f, round);
  });

  it("ignores unasked keys, including malformed values, on execute and replay", async () => {
    const f = await fixture(), round = await issued(f);
    const result = await complete(f, round, round.answer({ ...round.responses(), unasked: { action: "cancel" }, ignored: null }));
    expect(await complete(f, round)).toEqual(result);
    expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toHaveLength(2);
  });

  it.each(["wait", "tool"] as const)("validates every %s answer before claiming and permits a valid full retry", async (kind) => {
    const f = await fixture({ kind }), round = await issued(f);
    expect(round.keys).toHaveLength(2);
    const invalid = kind === "tool" ? { decision: "edit", args: '{"content":42}' } : { response: 42 };
    const response = await f.post(round.answer({ ...round.responses(), [round.keys[1]!]: { action: "accept", content: invalid } }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
    await unresolved(f, round);
    await complete(f, round);
  });

  it.each(["wait", "tool"] as const)("cancels a %s round without resolving even the earlier accepted key", async (kind) => {
    const f = await fixture({ kind }), round = await issued(f);
    const response = await f.post(round.answer({ ...round.responses(), [round.keys[1]!]: { action: "cancel" } }));
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ resultType: "complete", isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: "cancelled", runId: round.runId }) }] });
    expect((await f.client.getRun(round.runId)).status).toBe("cancelled");
    expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it.each(["wait", "tool"] as const)("resumes a repeated full %s answer once, including concurrent submissions", async (kind) => {
    const f = await fixture({ kind }), round = await issued(f), params = round.answer();
    const [first, duplicate] = await Promise.all([f.post(params), f.post(params)]);
    expect(first.status).toBe(200); expect(duplicate.status).toBe(200);
    const body = await first.json(); expect(body.result.isError).toBe(false);
    expect(await duplicate.json()).toEqual(body);
    expect(await complete(f, round)).toEqual(body.result);
    expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toHaveLength(2);
    expect(f.calls).toHaveLength(kind === "tool" ? 2 : 0);
  });

  it.each(["wait", "tool"] as const)("still completes a single-question %s round", async (kind) => {
    const f = await fixture({ kind, questions: ["Which region?"] }), round = await issued(f);
    expect(round.keys).toEqual([kind === "wait" ? waitKey("Which region?") : reviewKey("write-0", { content: "original" })]);
    await complete(f, round);
    expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toHaveLength(1);
  });

  it("declining a wait cancels without resolving any question", async () => {
    const f = await fixture(), round = await issued(f);
    const response = await f.post(round.answer({ ...round.responses(), [round.keys[1]!]: { action: "decline" } }));
    expect(response.status).toBe(200);
    expect(JSON.parse((await response.json()).result.content[0].text)).toEqual({ status: "declined", runId: round.runId });
    expect((await f.client.getRun(round.runId)).status).toBe("cancelled");
    expect((await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts).toEqual([]);
  });

  it("declining one tool rejects only that call and still approves the other", async () => {
    const f = await fixture({ kind: "tool" }), round = await issued(f);
    await complete(f, round, round.answer({ ...round.responses(), [round.keys[1]!]: { action: "decline" } }));
    expect(f.calls).toEqual([{ content: "original" }]);
    const resolved = (await listInterrupts(f.client, { status: "resolved", runId: round.runId })).interrupts;
    expect(resolved.map((row) => row.resolution?.decision).sort()).toEqual(["approve", "reject"]);
  });

  it("refuses more than twenty distinct questions without resolving anything", async () => {
    const f = await fixture({ questions: Array.from({ length: 21 }, (_, i) => `Question ${i}?`) });
    const response = await f.post();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
    expect((await listInterrupts(f.client, { status: "pending" })).interrupts).toHaveLength(21);
    expect((await listInterrupts(f.client, { status: "resolved" })).interrupts).toEqual([]);
  });
});
