// The trace tree and Try this call through the real /studio/v1 routes, in process, on the Research team and Support
// samples as they ship (their graphs, agents and read-only tools), loaded the way the loader loads them, with one
// change: the house model is a scripted function model under the same id (deterministic, keyless, paced, reporting
// usage, so the built-in price applies). Each researcher is a model -> tool -> model loop and the two run side by side.
//
// P22 (scripted): every model and tool call inside each agent step is a node of its step, the two researchers start
// within 50 ms of each other, and the turn's agent time is its wall-clock time. Try this call: one model call, no run
// created, no event added to the run, no tool run (the planned call is listed with its arguments), a write receipt
// saying nothing was applied, and refusals for a call that does not exist, a tool the agent lacks and a model no
// provider serves.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOmega, InMemoryTraceSink, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken,
  type StudioCallTryResult, type StudioReceipt, type StudioRunView, type StudioTraceModelCall, type StudioTraceStep, type StudioTraceToolCall,
  type StudioTraceTree
} from "@omega/studio-protocol";
import { HOUSE_MODEL } from "../../samples/support-desk/entries/house-model.ts";
import { acmeDocs, acmeNumbers } from "../../samples/support-desk/entries/research-data.ts";
import { team } from "../../samples/support-desk/entries/research-team.ts";
import { workflow as support } from "../../samples/support-desk/entries/support.ts";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_trace_tree_000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const QUESTION = "Why did refunds go up last month?";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hasToolResult = (request: ModelRequest) => request.messages.some((message) => message.role === "tool");
const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output });

/** Every model request the scripted house model was sent, by agent: the try must add exactly one. */
const sent: Array<{ readonly agent: string; readonly tools: readonly string[]; readonly temperature: number | undefined }> = [];

const house = functionModel({
  id: HOUSE_MODEL,
  respond: async (request) => {
    sent.push({ agent: request.agent.id, tools: request.tools.map((tool) => tool.name), temperature: request.temperature });
    await pause(40);
    const agent = request.agent.id;
    if (agent === "draft-reply") return { content: '{"route": "answer", "reason": "A-1003 is in transit with QuickShip."}', usage: usage(400, 20) };
    if (agent === "write-reply") return { content: "Your order A-1003 is on its way with QuickShip and should arrive on October 18.", usage: usage(500, 25) };
    if (agent === "writer") return { content: "Refunds rose because of late parcels (Numbers researcher; Policy researcher).", usage: usage(300, 40) };
    const name = agent === "numbers-researcher" ? "acme_numbers" : "acme_docs";
    if (hasToolResult(request) || request.tools.length === 0) return { content: `${agent} found three facts.`, usage: usage(220, 30) };
    return {
      content: "", usage: usage(120, 12),
      toolCalls: [{ id: `${name}-${sent.length}`, name, arguments: name === "acme_numbers" ? { metrics: [] } : { topics: ["refunds"] } }]
    };
  }
});

let server: StudioServerHandle;
let devStore: StudioDevStore;
let project: StudioProject;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-trace-tree-"));
  const app = createOmega({ providers: [house], tools: [acmeNumbers, acmeDocs], trace: new InMemoryTraceSink() });
  const body = loadWorkflowEntry(team, { module: { app }, where: "./entries/research-team.ts#team" });
  const supportApp = createOmega({ providers: [house], trace: new InMemoryTraceSink(), approveTool: studioRuntimeHooks().approveTool });
  const supportBody = loadWorkflowEntry(support, { module: { app: supportApp }, where: "./entries/support.ts#workflow" });
  project = {
    name: "trace-tree-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [
      { id: "research-team", kind: "team", label: "Research team", source: { module: "./entries/research-team.ts", export: "team" }, body },
      { id: "support", kind: "workflow", label: "Support", source: { module: "./entries/support.ts", export: "workflow" }, body: supportBody }
    ]
  };
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio", "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);

afterAll(async () => {
  await server?.close();
  devStore?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function get<T>(route: string): Promise<{ status: number; body: T; headers: Headers }> {
  const response = await fetch(server.url + route);
  return { status: response.status, body: await response.json() as T, headers: response.headers };
}
async function post<T>(route: string, body: unknown): Promise<{ status: number; body: T; headers: Headers }> {
  const response = await fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T, headers: response.headers };
}

let runId: string;
let agentRunId: string;
let tree: StudioTraceTree;

describe("the trace tree route on the Research team sample (scripted house model)", () => {
  beforeAll(async () => {
    const started = await post<StudioRunView>("/studio/v1/runs", { entry: "research-team", input: { question: QUESTION } });
    expect(started.status, JSON.stringify(started.body).slice(0, 400)).toBe(200);
    expect(started.body.status, JSON.stringify(started.body).slice(0, 600)).toBe("succeeded");
    runId = started.body.id;
    agentRunId = started.body.steps.find((step) => step.nodeId === "numbers")?.runtimeRunId ?? "";
    const read = await get<StudioTraceTree>(`/studio/v1/runs/${runId}/trace-tree`);
    expect(read.status).toBe(200);
    tree = read.body;
  }, 60_000);

  it("answers the OpenAPI shape, and the capability is advertised", async () => {
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
    const info = await get<{ capabilities: string[] }>("/studio/v1/info");
    expect(info.body.capabilities).toEqual(expect.arrayContaining(["trace", "call-try"]));
  });

  it("P22: nests every model and tool call of each researcher under its step, in the order they ran", () => {
    for (const nodeId of ["numbers", "policies"]) {
      const step = tree.nodes.find((node): node is StudioTraceStep => node.kind === "step" && node.nodeId === nodeId)!;
      const inside = tree.nodes.filter((node) => node.parentId === step.id);
      expect(inside.map((node) => node.kind)).toEqual(["model", "tool", "model"]);
      expect(step.modelCalls).toBe(2);
      expect(step.toolCalls).toBe(1);
      const used = inside[1] as StudioTraceToolCall;
      expect(used.call.status).toBe("succeeded");
      expect(used.call.arguments).toEqual(nodeId === "numbers" ? { metrics: [] } : { topics: ["refunds"] });
      expect(used.call.result).toBeDefined();
      const first = inside[0] as StudioTraceModelCall;
      expect(first.call.toolCalls.map((call) => call.name)).toEqual([used.call.toolName]);
      expect(first.call.content?.prompt.some((message) => message.role === "system")).toBe(true);
    }
  });

  it("P22: the two researchers start within 50 ms of each other, and agent time is the wall-clock time (no person waited)", () => {
    const [numbers, policies] = ["numbers", "policies"].map((nodeId) => tree.nodes.find((node) => node.kind === "step" && node.nodeId === nodeId)!);
    expect(Math.abs(numbers!.offsetMs! - policies!.offsetMs!)).toBeLessThanOrEqual(50);
    const writer = tree.nodes.find((node) => node.kind === "step" && node.nodeId === "writer")!;
    expect(writer.offsetMs!).toBeGreaterThanOrEqual(Math.max(numbers!.offsetMs! + numbers!.durationMs!, policies!.offsetMs! + policies!.durationMs!) - 5);
    expect(tree.humanWaitMs).toBe(0);
    expect(tree.agentMs + tree.idleMs).toBe(tree.wallMs);
    expect(tree.idleMs).toBe(0);
  });

  it("prices every call (the house model has a built-in price) and the steps add up to the run line", async () => {
    const calls = tree.nodes.filter((node): node is StudioTraceModelCall => node.kind === "model");
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.cost.usd).toBeGreaterThan(0);
      expect(call.call.price).toBeDefined();
    }
    const totals = await get<{ tokens: { total: number }; modelCalls: number; cost: { usd: number } }>(`/studio/v1/runs/${runId}/totals`);
    const steps = tree.nodes.filter((node): node is StudioTraceStep => node.kind === "step");
    expect(steps.reduce((sum, step) => sum + step.tokens.total, 0)).toBe(totals.body.tokens.total);
    expect(steps.reduce((sum, step) => sum + step.modelCalls, 0)).toBe(totals.body.modelCalls);
    expect(tree.cost.usd).toBe(totals.body.cost.usd);
  });

  it("gives each step its input and output, and the turn's input step and answer step too", () => {
    const writer = tree.nodes.find((node): node is StudioTraceStep => node.kind === "step" && node.nodeId === "writer")!;
    expect(String(writer.input)).toContain(QUESTION);
    expect(JSON.stringify(writer.output)).toContain("Refunds rose because of late parcels");
  });

  it("keeps the standalone internal-run hint off all Serve run reads", async () => {
    expect(agentRunId).toMatch(/^run_[0-9a-f-]+$/i);
    const serve = await startStudioServer({ token: TOKEN, project, devStore, identity: { mode: "serve", authHandlers: true } });
    try {
      for (const suffix of ["", "/trace", "/trace-tree"]) {
        const route = `/studio/v1/runs/${agentRunId}${suffix}`;
        const standalone = await get(route);
        expect(standalone.status, route).toBe(404);
        expect(standalone.body, route).toMatchObject({ error: { code: "not_found", details: { workflowRunId: runId } } });
        const served = await fetch(serve.url + route);
        expect(served.status, route).toBe(404);
        const body = await served.json();
        expect(body, route).toMatchObject({ error: { code: "not_found" } });
        expect(body, route).not.toHaveProperty("error.details.workflowRunId");
        expect(JSON.stringify(body), route).not.toContain(runId);
      }
    } finally { await serve.close(); }
  });

  it("refuses a query parameter", async () => {
    expect((await get(`/studio/v1/runs/${runId}/trace-tree?x=1`)).status).toBe(400);
  });
});

describe("Try this call on the Research team sample", () => {
  const firstCall = () => tree.nodes.find((node): node is StudioTraceModelCall => node.kind === "model" && node.nodeId === "numbers")!;
  const tryPath = (callId: string) => `/studio/v1/runs/${runId}/calls/${encodeURIComponent(callId)}/try`;

  it("sends that one call as recorded: one model request, no run, no event, no tool run, a planned call with its arguments", async () => {
    const before = { runs: (await get<{ runs: unknown[] }>("/studio/v1/runs")).body.runs.length, events: devStore.events.list(runId).length, sent: sent.length };
    const tried = await post<StudioCallTryResult>(tryPath(firstCall().id), {});
    expect(tried.status).toBe(200);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryResult" }, tried.body, document)).toEqual([]);
    expect(tried.body).toMatchObject({ runId, callId: firstCall().id, nodeId: "numbers", model: HOUSE_MODEL, changed: [], tools: ["acme_numbers"] });
    expect(tried.body.plannedToolCalls).toEqual([{ id: expect.any(String), name: "acme_numbers", arguments: { metrics: [] } }]);
    expect(tried.body.costUsd).toBeGreaterThan(0);
    expect(sent.length - before.sent).toBe(1);
    expect(sent.at(-1)).toMatchObject({ agent: "numbers-researcher", tools: ["acme_numbers"] });
    expect((await get<{ runs: unknown[] }>("/studio/v1/runs")).body.runs.length).toBe(before.runs);
    expect(devStore.events.list(runId).length).toBe(before.events);
    const after = await get<StudioTraceTree>(`/studio/v1/runs/${runId}/trace-tree`);
    expect(after.body.nodes.filter((node) => node.kind === "tool")).toHaveLength(2);
    const receiptId = tried.headers.get("studio-receipt-id");
    expect(receiptId).toBeTruthy();
    const receipts = await get<{ receipts: StudioReceipt[] }>(`/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);
    const receipt = receipts.body.receipts.find((item) => item.id === receiptId)!;
    expect(receipt.summary).toBe("Tried a model call again as recorded; nothing was applied to the agent");
    expect(JSON.stringify(receipt)).not.toContain("acme is a fictional");
  });

  it("sends a changed prompt, temperature and tool list, and says what changed", async () => {
    const kept = firstCall().call.content!.prompt.filter((message) => message.role !== "note");
    const messages = kept.map((message) => (message.role === "system" ? { role: "system", content: `${message.content} Answer in one line.` } : { role: message.role, content: message.content }));
    const tried = await post<StudioCallTryResult>(tryPath(firstCall().id), { messages, temperature: 0.4, tools: [] });
    expect(tried.status).toBe(200);
    expect([...tried.body.changed].sort()).toEqual(["messages", "temperature", "tools"]);
    expect(tried.body.plannedToolCalls).toEqual([]);
    expect(sent.at(-1)).toMatchObject({ agent: "numbers-researcher", tools: [], temperature: 0.4 });
  });

  it("refuses a call the run does not have, a tool the agent does not have, and a model no provider serves", async () => {
    expect((await post<{ error: { code: string } }>(tryPath("model_nope"), {})).body.error.code).toBe("call_not_found");
    const tool = await post<{ error: { code: string } }>(tryPath(firstCall().id), { tools: ["issue_refund"] });
    expect([tool.status, tool.body.error.code]).toEqual([422, "unknown_tool"]);
    const model = await post<{ error: { code: string } }>(tryPath(firstCall().id), { model: "no-such-model" });
    expect([model.status, model.body.error.code]).toEqual([422, "model_unavailable"]);
    const shape = await post<{ error: { code: string } }>(tryPath(firstCall().id), { messages: [{ role: "note", content: "x" }] });
    expect(shape.status).toBe(400);
  });
});


describe("Rerun from this step with the tried settings (a fork that names a setting)", () => {
  it("puts the settings in a setting, replays from the step before the call with it, and the rerun's model calls use it", async () => {
    const created = await post<{ id: string }>("/studio/v1/entries/research-team/presets", {
      name: "Draft", config: { nodes: { numbers: { instructions: "Find the numbers. Answer in one line.", temperature: 0.3 } } }
    });
    expect(created.status).toBe(201);
    const view = (await get<StudioRunView>(`/studio/v1/runs/${runId}`)).body;
    const before = view.checkpoints.findIndex((checkpoint) => checkpoint.nextNodeIds.includes("numbers"));
    expect(before).toBeGreaterThanOrEqual(0);
    const request = { checkpointId: view.checkpoints[before]!.id, preset: { id: created.body.id }, reason: "Rerun from Numbers researcher with the tried settings" };
    const plan = await post<{ plan: { willRun: string[]; kind: string } }>(`/studio/v1/runs/${runId}/fork?dryRun=1`, request);
    expect(plan.status).toBe(200);
    expect(plan.body.plan.willRun).toContain("numbers");
    const sentBefore = sent.length;
    const forked = await post<{ run: StudioRunView }>(`/studio/v1/runs/${runId}/fork`, request);
    expect(forked.status).toBe(201);
    expect(forked.body.run.status).toBe("succeeded");
    expect(forked.body.run.preset).toMatchObject({ id: created.body.id, name: "Draft", version: 1 });
    const numbers = sent.slice(sentBefore).filter((item) => item.agent === "numbers-researcher");
    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers.every((item) => item.temperature === 0.3)).toBe(true);
    const others = sent.slice(sentBefore).filter((item) => item.agent === "policy-researcher");
    expect(others.every((item) => item.temperature === undefined)).toBe(true);
    // The run it came from is unchanged, and it ran as written.
    expect((await get<StudioRunView>(`/studio/v1/runs/${runId}`)).body.preset).toBeUndefined();
  });

  it("refuses a setting that is not this entry's", async () => {
    const view = (await get<StudioRunView>(`/studio/v1/runs/${runId}`)).body;
    const refused = await post<{ error: { code: string } }>(`/studio/v1/runs/${runId}/fork?dryRun=1`, {
      checkpointId: view.checkpoints[0]!.id, preset: { id: "preset_nope" }
    });
    expect([refused.status, refused.body.error.code]).toEqual([404, "preset_not_found"]);
  });
});

describe("the trace tree of a Support turn (a tool step, then two agent steps)", () => {
  it("nests the tool step's own call and each agent's model call under its step, with inputs and outputs", async () => {
    const started = await post<StudioRunView>("/studio/v1/runs", { entry: "support", input: { message: "Where is my order A-1003?" } });
    expect(started.body.status, JSON.stringify(started.body).slice(0, 400)).toBe("succeeded");
    const read = (await get<StudioTraceTree>(`/studio/v1/runs/${started.body.id}/trace-tree`)).body;
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, read, document)).toEqual([]);
    const stepOf = (nodeId: string) => read.nodes.find((node): node is StudioTraceStep => node.kind === "step" && node.nodeId === nodeId)!;
    const lookup = read.nodes.filter((node) => node.parentId === stepOf("lookup").id);
    expect(lookup.map((node) => node.kind)).toEqual(["tool"]);
    expect((lookup[0] as StudioTraceToolCall).call).toMatchObject({ toolName: "lookup_order", source: "node", status: "succeeded" });
    expect(stepOf("lookup").nodeKind).toBe("tool");
    for (const nodeId of ["draft", "reply"]) {
      const inside = read.nodes.filter((node) => node.parentId === stepOf(nodeId).id);
      expect(inside.map((node) => node.kind)).toEqual(["model"]);
      expect(stepOf(nodeId).tokens.total).toBe((inside[0] as StudioTraceModelCall).tokens.total);
    }
    expect(JSON.stringify(stepOf("reply").output)).toContain("A-1003");
    expect(stepOf("lookup").offsetMs! <= stepOf("draft").offsetMs!).toBe(true);
    expect(stepOf("draft").offsetMs! <= stepOf("reply").offsetMs!).toBe(true);
  });
});
