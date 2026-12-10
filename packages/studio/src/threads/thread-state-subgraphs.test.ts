// Deterministic native workflows over real HTTP routes and SQLite; the bridge run is a transport
// simulation (omega-bridge/1 frames), NOT an actual Python/LangGraph run, and the omega-agent run uses a
// scripted model. No live provider or external service.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, bridgeWorkflow, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema, type StudioCheckpoint } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import * as views from "./run-views.js";
import { subgraphlessRunKind } from "./subgraph-state.js";

const SCRATCH = fileURLToPath(new URL("../../../../.omega/thread-state-subgraphs/", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

const asking: AgentWorkflow = {
  id: "asking", name: "Asking child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "ask" }, { id: "b", source: "ask", target: "out" }]
};
const around = (id: string, kind: "workflow" | "map", child: AgentWorkflow): AgentWorkflow => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind, config: { workflow: child as unknown as JsonObject } }, { id: "final", kind: "output" }],
  edges: [{ id: "i-m", source: "input", target: "mid" }, { id: "m-f", source: "mid", target: "final" }]
});
// A child whose tool is not registered: it fails deterministically, and the parent fails with it.
const breaking: AgentWorkflow = {
  id: "breaking", name: "Failing child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "boom", kind: "tool", config: { tool: "not-registered" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "boom" }, { id: "b", source: "boom", target: "out" }]
};
const parent = around("parent", "workflow", asking);
const failing = around("failing", "workflow", breaking);
const mapped = around("mapped", "map", asking);
// Five child levels under the top-level run: mid -> mid -> mid -> mid -> mid(asking).
let chain: AgentWorkflow = asking;
for (let level = 5; level >= 1; level -= 1) chain = around(level === 1 ? "deep" : `level-${level}`, "workflow", chain);
const deep = chain;
const schemas = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
// The strict published StudioThreadState / StudioThreadSubgraphState schemas, checked on every real body.
const expectSchema = (body: unknown) =>
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioThreadState" }, body, schemas)).toEqual([]);
const graph: BridgeDescribedEntry = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: []
};

// `reopen` serves the same store and directory again; `without` leaves that entry out of the manifest, and
// `unfinished` makes the omega-agent stream end without its finish event.
async function fixture(options: { readonly reopen?: string; readonly without?: string; readonly unfinished?: boolean } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = options.reopen ?? await mkdtemp(path.join(SCRATCH, "subgraphs-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const dataRoot = path.join(dir, "bridge");
  await mkdir(dataRoot, { recursive: true });
  const stream = `event: final\ndata: ${JSON.stringify({ output: "done" })}\n\n`;
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  const helper = omegaAgentEntry({ id: "helper", name: "Helper", create: async () => {
    const agent = await createOmegaAgent({ workspaceRoot: dir, provider: scriptedModel({ stream: true, turns: ["A scripted reply."] }) });
    // The handle is frozen: an object over it shadows only `stream`, which yields nothing (so no finish event).
    return options.unfinished === true ? Object.create(agent, { stream: { value: async function* () { /* no finish event */ } } }) : agent;
  } });
  const project: StudioProject = {
    name: "subgraphs-test", root: dir, source: "manifest", secretValues: [],
    entries: [
      ...[parent, mapped, deep, failing].map((workflow) => ({
        id: workflow.id, kind: "workflow", label: workflow.name, source: { module: `./${workflow.id}.ts`, export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } }
      })),
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id },
        body: bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: bridge,
          threads: new BridgeThreadStore(dataRoot, graph.id), hidden: [], lastLine: () => "" }) },
      { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.ts", export: "helper" }, body: omegaAgentEntryKind.load(helper) }
    ].filter((entry) => entry.id !== options.without)
  };
  const server = await startStudioServer({ project, devStore });
  let open = true;
  const close = async () => { if (!open) return; open = false; await server.close(); devStore.close(); };
  cleanups.push(async () => { await close(); if (options.reopen === undefined) await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const get = async (threadId: string, query = "") => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/state${query}`, {
      headers: { authorization: `Bearer ${server.token}` }
    });
    return { status: response.status, text: await response.text() };
  };
  const json = async (threadId: string, query = "") => {
    const response = await get(threadId, query);
    return { status: response.status, body: JSON.parse(response.text) as Record<string, any> };
  };
  return { client, get, json, dir, close };
}

describe("thread state with nested subgraph state", () => {
  it("nests the waiting child's own state under its node and leaves the default response unchanged", async () => {
    const { client, get, json } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    const run = await client.runOnThread(thread.id, { input: "go" });
    expect(run.status).toBe("waiting");
    const plain = await get(thread.id);
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.text)).not.toHaveProperty("subgraphs");
    expect((await get(thread.id, "?subgraphs=false")).text).toBe(plain.text);

    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    const { subgraphs, ...rest } = nested.body;
    expect(rest).toEqual(JSON.parse(plain.text));
    expect(subgraphs).toHaveLength(1);
    const [child] = subgraphs;
    expect(child).toMatchObject({ node: "mid", namespace: "mid", cut: false, subgraphs: [] });
    expect(child.state).toMatchObject({ threadId: thread.id, status: "waiting", phase: "waiting", next: ["ask"] });
    expect(child.state.runId).not.toBe(run.id);
    expect(child.state.values.input).toBe("go");
    expect(child.state.values.steps.map((step: { nodeId: string }) => step.nodeId)).toContain("ask");
    expect(child).not.toHaveProperty("index");
    expectSchema(nested.body);
  });

  it("reads nested state as of a selected checkpoint, and none once the child has finished", async () => {
    const { client, get, json } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    const waiting = await client.runOnThread(thread.id, { input: "go" });
    const parked = waiting.lastCheckpointId!;
    const resumed = await client.resume(waiting.id, { checkpointId: parked, metadata: { workflowResumes: { "mid/answer": "ok" } } });
    expect(resumed.status).toBe("succeeded");

    const at = `?checkpointId=${encodeURIComponent(parked)}`;
    const old = await json(thread.id, `${at}&subgraphs=true`);
    expect(old.status).toBe(200);
    expect(old.body.state.checkpointId).toBe(parked);
    expect(old.body.subgraphs).toHaveLength(1);
    expect(old.body.subgraphs[0]).toMatchObject({ node: "mid", namespace: "mid", state: { status: "waiting", next: ["ask"] } });
    const { subgraphs: _old, ...oldRest } = old.body;
    expect(oldRest).toEqual(JSON.parse((await get(thread.id, at)).text));
    expect((await get(thread.id, `${at}&subgraphs=false`)).text).toBe((await get(thread.id, at)).text);

    const latest = await json(thread.id, "?subgraphs=true");
    expect(latest.body.state.status).toBe("succeeded");
    expect(latest.body.subgraphs).toEqual([]);
  });

  it("returns one entry per waiting map item with its index", async () => {
    const { client, json } = await fixture();
    const thread = await client.createThread({ entryId: "mapped" });
    const run = await client.runOnThread(thread.id, { input: ["first", "second"] });
    expect(run.status).toBe("waiting");
    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    const items = nested.body.subgraphs as Array<Record<string, any>>;
    expect(items.map((item) => [item.node, item.namespace, item.index])).toEqual([["mid", "mid", 0], ["mid", "mid", 1]]);
    expect(items.map((item) => item.state.values.input)).toEqual(["first", "second"]);
    expect(new Set(items.map((item) => item.state.runId)).size).toBe(2);
    expectSchema(nested.body);
  });

  it("cuts the nesting below four levels with a flag", async () => {
    const { client, json } = await fixture();
    const thread = await client.createThread({ entryId: "deep" });
    const run = await client.runOnThread(thread.id, { input: "go" });
    expect(run.status).toBe("waiting");
    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    const namespaces: string[] = [];
    let level = nested.body.subgraphs as Array<Record<string, any>>;
    let last: Record<string, any> | undefined;
    while (level.length > 0) {
      expect(level).toHaveLength(1);
      last = level[0]!;
      namespaces.push(last.namespace);
      level = last.subgraphs;
    }
    expect(namespaces).toEqual(["mid", "mid:mid", "mid:mid:mid", "mid:mid:mid:mid"]);
    expect(last).toMatchObject({ cut: true, subgraphs: [] });
    expect(last!.state.status).toBe("waiting");
    expectSchema(nested.body);

    // The default response keeps every embedded child checkpoint; a nested entry's values keep each child's
    // record but not its checkpoint (that child is the next `subgraphs` level, or is cut), so no level repeats
    // its subtree and the cut entry holds nothing from below the limit.
    const childRuns = (values: Record<string, any>) => values.steps.find((step: { nodeId: string }) => step.nodeId === "mid").childRuns;
    expect(childRuns(nested.body.state.values)[0].checkpoint).toBeDefined();
    let entry = nested.body.subgraphs[0] as Record<string, any>;
    for (let depth = 1; depth <= 4; depth += 1) {
      const runs = childRuns(entry.state.values);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "waiting" });
      expect(runs[0]).not.toHaveProperty("checkpoint");
      expect(runs[0]).not.toHaveProperty("checkpoints");
      if (depth < 4) expect(runs[0].runId).toBe(entry.subgraphs[0].state.runId);
      entry = entry.subgraphs[0] ?? entry;
    }
    expect(JSON.stringify(last!.state.values).match(/"childRuns"/g)).toHaveLength(1);
    expect(JSON.stringify(nested.body.state.values).match(/"childRuns"/g)!.length).toBeGreaterThan(5);
  });

  it("includes a failed child on the resume frontier of a failed parent", async () => {
    const { client, json } = await fixture();
    const thread = await client.createThread({ entryId: "failing" });
    const run = await client.runOnThread(thread.id, { input: "go" });
    expect(run.status).toBe("failed");
    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    expect(nested.body.state.phase).toBe("failed");
    expect(nested.body.subgraphs).toHaveLength(1);
    expect(nested.body.subgraphs[0]).toMatchObject({ node: "mid", namespace: "mid", cut: false, subgraphs: [],
      state: { status: "failed", phase: "failed", output: null } });
    expect(nested.body.subgraphs[0].state.runId).not.toBe(run.id);
    expect(nested.body).not.toHaveProperty("subgraphsUnavailable");
    expectSchema(nested.body);
  });

  it("marks subgraphs unavailable for a bridge run instead of failing", async () => {
    const { client, get, json } = await fixture();
    const thread = await client.createThread({ entryId: "graph" });
    const run = await client.runOnThread(thread.id, { input: "hello" });
    expect(run.status).toBe("succeeded");
    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    const { subgraphs, subgraphsUnavailable, ...rest } = nested.body;
    expect(rest).toEqual(JSON.parse((await get(thread.id)).text));
    expect(subgraphs).toEqual([]);
    expect(subgraphsUnavailable).toEqual({ runKind: "bridge", reason: "subgraphs unavailable for this run kind" });
    expectSchema(nested.body);

    // The same marker at a selected checkpoint, beside that checkpoint's unchanged state.
    const at = `?checkpointId=${encodeURIComponent(run.lastCheckpointId!)}`;
    const selected = await json(thread.id, `${at}&subgraphs=true`);
    expect(selected.status).toBe(200);
    const { subgraphs: none, subgraphsUnavailable: marker, ...selectedRest } = selected.body;
    expect(selectedRest).toEqual(JSON.parse((await get(thread.id, at)).text));
    expect(none).toEqual([]);
    expect(marker).toEqual({ runKind: "bridge", reason: "subgraphs unavailable for this run kind" });
  });

  it("marks subgraphs unavailable for an omega-agent run", async () => {
    const { client, get, json } = await fixture();
    const thread = await client.createThread({ entryId: "helper" });
    const run = await client.sendChatMessage(thread.id, { message: "hello" });
    expect(run.status).toBe("succeeded");
    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    const { subgraphs, subgraphsUnavailable, ...rest } = nested.body;
    expect(rest).toEqual(JSON.parse((await get(thread.id)).text));
    expect(subgraphs).toEqual([]);
    expect(subgraphsUnavailable).toEqual({ runKind: "omega-agent", reason: "subgraphs unavailable for this run kind" });
    expectSchema(nested.body);
  });

  it("keeps the unavailable marker for an omega-agent run with no checkpoint after its entry leaves the manifest", async () => {
    // The agent's stream ends with no finish event, so the run ends before it records any checkpoint.
    const first = await fixture({ unfinished: true });
    const thread = await first.client.createThread({ entryId: "helper" });
    await first.client.sendChatMessage(thread.id, { message: "hello" }).catch(() => undefined);
    const [only] = (await first.client.threadRuns(thread.id)).runs;
    expect(only).toMatchObject({ lastCheckpointId: null });
    expect(["failed", "interrupted"]).toContain(only!.status);
    await first.close();

    const { json } = await fixture({ reopen: first.dir, without: "helper" });
    const nested = await json(thread.id, "?subgraphs=true");
    expect(nested.status).toBe(200);
    expect(nested.body).toMatchObject({ runId: only!.id, subgraphs: [] });
    expect(nested.body.subgraphsUnavailable).toEqual({ runKind: "omega-agent", reason: "subgraphs unavailable for this run kind" });
    expectSchema(nested.body);
  });

  it("reads the run kind from the run's own workflow, then its checkpoint, then the current entry", () => {
    const native: AgentWorkflow = parent;
    expect(subgraphlessRunKind(bridgeWorkflow(graph), undefined, undefined)).toBe("bridge");
    expect(subgraphlessRunKind({ ...native, metadata: { studioAdapter: "omega-agent" } }, undefined, "workflow")).toBe("omega-agent");
    // Without a recorded adapter workflow, the checkpoint's own marker decides, ahead of the current entry.
    const checkpoint = (state: JsonObject) => ({ state }) as unknown as StudioCheckpoint;
    expect(subgraphlessRunKind(undefined, checkpoint({ omegaAgentSessionId: "s-1" }), undefined)).toBe("omega-agent");
    expect(subgraphlessRunKind(native, checkpoint({ bridge: { entryId: "graph" } }), "workflow")).toBe("bridge");
    expect(subgraphlessRunKind(native, checkpoint({ omegaAgentSessionId: "s-1" }), "bridge")).toBe("omega-agent");
    expect(subgraphlessRunKind(bridgeWorkflow(graph), checkpoint({ omegaAgentSessionId: "s-1" }), undefined)).toBe("bridge");
    expect(subgraphlessRunKind(native, checkpoint({ bridge: "not-an-object", omegaAgentSessionId: 1 }), undefined)).toBeUndefined();
    expect(subgraphlessRunKind(native, undefined, "bridge")).toBe("bridge");
    expect(subgraphlessRunKind(native, undefined, "workflow")).toBeUndefined();
    expect(subgraphlessRunKind(undefined, undefined, undefined)).toBeUndefined();
  });

  it("keeps an empty thread's nulls and only reads this thread's runs", async () => {
    const { client, json } = await fixture();
    const own = await client.createThread({ entryId: "parent" });
    expect(await json(own.id, "?subgraphs=true")).toEqual({ status: 200, body: { threadId: own.id, runId: null, state: null, subgraphs: [] } });
    const foreign = await client.createThread({ entryId: "parent" });
    await client.runOnThread(foreign.id, { input: "foreign-private-data" });
    const ownRun = await client.runOnThread(own.id, { input: "own" });
    const reads = vi.spyOn(views, "readRunView");
    const nested = await json(own.id, "?subgraphs=true");
    expect(nested.body.subgraphs).toHaveLength(1);
    expect(JSON.stringify(nested.body)).not.toContain("foreign-private-data");
    expect(new Set(reads.mock.calls.map((args) => args[1]))).toEqual(new Set([ownRun.id]));
  });

  it.each([
    ["?subgraphs=", "subgraphs"], ["?subgraphs=yes", "subgraphs"], ["?subgraphs=TRUE", "subgraphs"], ["?subgraphs=1", "subgraphs"],
    ["?subgraphs=true&subgraphs=true", "subgraphs"], ["?subgraphs=true&other=1", "other"], ["?checkpointId=&subgraphs=true", "checkpointId"]
  ])("rejects invalid state query %s with its field", async (query, field) => {
    const { client, json } = await fixture();
    const thread = await client.createThread({ entryId: "parent" });
    expect(await json(thread.id, query)).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field } } } });
  });
});
