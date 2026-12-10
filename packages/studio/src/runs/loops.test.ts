// Bounded loops through the real /studio/v1 routes, in process, on a file-backed dev store. The entry is the sample
// "draft, review, revise until approved, max 3" with functionModel writer and reviewer (deterministic: each reply is
// a function of the request). Checked against the strict OpenAPI schemas: the graph document's loop edge, pass
// numbers on steps and on `tasks` frames, the run's stop reason, the per-run step limit on both execution paths
// (an OmegaApp and the bare runner), its 400s, a fork preview's "runs at most N more passes", and the refusal of a graph
// with an approval step in a child workflow inside a loop (one approval would otherwise answer every pass).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineTool, defineWorkflow, EchoModelProvider, InMemoryTraceSink, InMemoryWorkflowRunStore, inputStep, OmegaRuntime, outputStep, ProviderRegistry,
  ToolRegistry, workflowEdge, workflowLoopEdge, type AgentWorkflow, type JsonObject
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient, StudioClientError, studioLoopPassesOf, studioOpenApiDocument, studioPassLabel, validateStudioJsonSchema, withStudioToken,
  type StudioRunView
} from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const document = studioOpenApiDocument();
const valid = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const version = (text: string) => Math.max(0, ...[...text.matchAll(/Draft v(\d+)/g)].map((match) => Number(match[1])));

/** The sample's graph, agents and two functionModel providers; the reviewer approves draft `approveAt` (null: never). */
function sample(approveAt: number | null) {
  const writer = functionModel({ id: "loops-writer-deterministic", respond: (request) => `Draft v${version(JSON.stringify(request.messages.at(-1))) + 1}` });
  const reviewer = functionModel({ id: "loops-reviewer-deterministic", respond: (request) => {
    const draft = version(JSON.stringify(request.messages.at(-1)));
    return approveAt !== null && draft >= approveAt ? "APPROVED" : `REVISE: Draft v${draft} needs a sharper first line.`;
  } });
  const write = agent({ id: "writer", name: "Writer", model: writer.id, instructions: "Write.", memory: false });
  const review = agent({ id: "reviewer", name: "Reviewer", model: reviewer.id, instructions: "Review.", memory: false });
  const definition = defineWorkflow({
    id: "revise-until-approved", name: "Draft, review, revise until approved",
    steps: [inputStep("brief"), agentStep("draft", write, { input: { brief: "{{input}}", feedback: "{{nodes.review.content}}" } }),
      agentStep("review", review, { input: { draft: "{{nodes.draft.content}}" } }), outputStep("publish")],
    edges: [workflowEdge("brief", "draft"), workflowEdge("draft", "review"),
      workflowLoopEdge("review", "draft", { id: "revise", label: "until approved", until: { path: "output.content", equals: "APPROVED" }, maxPasses: 3 }),
      workflowEdge("review", "publish", { kind: "fallback" })]
  });
  return { definition, writer, reviewer, agents: [write.spec, review.spec] };
}

function entry(id: string, approveAt: number | null): StudioProjectEntry {
  const { definition, writer, reviewer } = sample(approveAt);
  const app = createOmega({ providers: [writer, reviewer], trace: new InMemoryTraceSink() });
  const workflow = definition.workflow;
  return { id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } } };
}

function nestedEntry(): StudioProjectEntry {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(defineTool({
      name: "step", description: "Record a deterministic step.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) { return { id: String(input.id), stop: false }; }
    }))
  });
  const step = (id: string) => ({ id, kind: "tool" as const, config: { tool: "step", arguments: { id } } });
  const until = { path: "output.content.stop", equals: true };
  const workflow: AgentWorkflow = {
    id: "nested", name: "nested", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, step("a"), step("b"), step("c"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-a", source: "in", target: "a" }, { id: "a-b", source: "a", target: "b" }, { id: "b-c", source: "b", target: "c" },
      { id: "inner", source: "b", target: "b", loop: { until, maxPasses: 2 } },
      { id: "outer", source: "c", target: "a", loop: { until, maxPasses: 3 } },
      { id: "c-out", source: "c", target: "out", kind: "fallback" }
    ]
  };
  return { id: "nested", kind: "workflow", label: "nested", source: { module: "./entries/nested.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: { runtime } } } };
}

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-loops-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start() {
  const dir = workspace();
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "loops-unit", root: dir, source: "manifest", secretValues: [], entries: [entry("loop", 2), entry("strict", null), nestedEntry()] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), server };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const passes = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId).map((step) => studioPassLabel(studioLoopPassesOf(step)));

describe("loops over /studio/v1, functionModel (deterministic)", () => {
  it("the graph document carries the loop edge as declared, schema-valid", async () => {
    const { client } = await start();
    const graph = await client.entryGraph("loop");
    expect(valid("StudioGraphDocument", graph)).toEqual([]);
    expect(graph.edges.find((edge) => edge.id === "revise")).toMatchObject({
      source: "review", target: "draft", label: "until approved", loop: { until: { path: "output.content", equals: "APPROVED" }, maxPasses: 3 }
    });
    expect(graph.edges.filter((edge) => edge.loop !== undefined)).toHaveLength(1);
    expect(graph.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("a run ends when approved at pass 2: passes on steps and tasks frames, the stop reason, all schema-valid", async () => {
    const { client, server } = await start();
    const run = await client.run({ entry: "loop", input: "Announce loops" });
    expect(valid("StudioRunView", run)).toEqual([]);
    expect(run.status).toBe("succeeded");
    expect(passes(run, "draft")).toEqual(["pass 1 of 3", "pass 2 of 3"]);
    expect(run.stopReason).toMatchObject({ kind: "finished", message: 'Finished: loop "revise" exit condition met at pass 2' });
    const response = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/stream?streamMode=tasks`,
      withStudioToken(server.token, { headers: { "last-event-id": "0" } }));
    expect(response.status).toBe(200);
    const tasks = (await response.text()).split("\n\n").flatMap((block) => {
      const data = /^data: (.*)$/m.exec(block)?.[1];
      return /^event: tasks$/m.test(block) && data !== undefined ? [JSON.parse(data).data as { nodeId: string; phase: string; loopPasses?: unknown }] : [];
    });
    expect(tasks.filter((task) => task.nodeId === "review" && task.phase === "started").map((task) => task.loopPasses))
      .toEqual([[{ edgeId: "revise", pass: 1, maxPasses: 3 }], [{ edgeId: "revise", pass: 2, maxPasses: 3 }]]);
    expect(tasks.find((task) => task.nodeId === "brief")?.loopPasses).toBeUndefined();
  });

  it("a reviewer that never approves hits 3 passes; a step limit set for the run stops it sooner", async () => {
    const { client } = await start();
    const full = await client.run({ entry: "strict", input: "Announce loops" });
    expect(full.stopReason?.message).toBe('Finished: loop "revise" hit 3 passes');
    const cut = await client.run({ entry: "strict", input: "Announce loops", metadata: { studioStepLimit: 4 } });
    expect(valid("StudioRunView", cut)).toEqual([]);
    expect(cut.status).toBe("failed");
    expect(cut.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 4, message: 'Stopped at the step limit of 4 steps: loop "revise" in pass 2 of 3' });
    expect(cut.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review", "draft"]);
  });

  it("the run keeps its step limit: paused at a breakpoint and continued, it still stops at 4 steps", async () => {
    const { client } = await start();
    const paused = await client.run({ entry: "strict", input: "Announce loops", metadata: { studioStepLimit: 4 }, breakpoints: { before: ["review"] } });
    expect(paused.status).toBe("paused");
    expect(paused.steps.map((step) => step.nodeId)).toEqual(["brief", "draft"]);
    const done = await client.continueRun(paused.id, { breakpoints: { before: [], after: [] } });
    expect(done.status).toBe("failed");
    expect(done.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review", "draft"]);
    expect(done.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 4 });
  });

  it("refuses a step limit that is not a whole number from 1 to 10000 before anything starts", async () => {
    const { client } = await start();
    for (const bad of [0, 2.5, "8", 10_001]) {
      const error = await refusal(client.run({ entry: "loop", input: "x", metadata: { studioStepLimit: bad } }));
      expect([error.status, error.code, error.details?.field], String(bad)).toEqual([400, "invalid_run", "metadata.studioStepLimit"]);
    }
    expect((await client.listRuns()).runs).toEqual([]);
  });

  it("a fork preview mid-loop says how many more passes may run; editing the review to APPROVED ends the loop in the fork", async () => {
    const { client } = await start();
    const parent = await client.runOnThread((await client.createThread({ entryId: "loop" })).id, { input: "Announce loops" });
    const back = parent.checkpoints.find((checkpoint) => checkpoint.superstep === 2)!;
    const replay = await client.previewFork(parent.id, { checkpointId: back.id });
    expect(valid("StudioForkPreview", replay)).toEqual([]);
    expect(replay.plan.loops).toEqual([{
      edgeId: "revise", source: "review", target: "draft", maxPasses: 3, pass: 2, status: "running", remainingPasses: 2,
      message: "in pass 2 of 3: runs at most 2 more passes (this one included)"
    }]);
    const forked = await client.fork(parent.id, { checkpointId: back.id, patch: [{ nodeId: "review", op: "replace", path: "/content", value: "APPROVED" }] });
    expect(forked.plan.frontier).toEqual(["publish"]);
    expect(forked.plan.loops?.[0]).toMatchObject({ status: "exited", remainingPasses: 0, message: "ended: exit condition met at pass 1" });
    expect(forked.run.status).toBe("succeeded");
    expect(forked.run.stopReason?.message).toBe('Finished: loop "revise" exit condition met at pass 1');
    // Only the publish step ran after the edited checkpoint: no new draft, no new review.
    expect(forked.run.steps.filter((step) => step.superstep > back.superstep).map((step) => step.nodeId)).toEqual(["publish"]);
    expect((forked.run.output as { content?: unknown }).content).toBe("APPROVED");
  });

  it("nested-loop fork previews report the enclosing-loop upper bound and replay it", async () => {
    const { client } = await start();
    const parent = await client.run({ entry: "nested", input: "go" });
    const back = parent.checkpoints.find((checkpoint) => checkpoint.superstep === 2)!;
    const preview = await client.previewFork(parent.id, { checkpointId: back.id });
    expect(preview.plan.loops).toEqual([
      {
        edgeId: "inner", source: "b", target: "b", maxPasses: 2, pass: 2, status: "running", remainingPasses: 5,
        message: "in pass 2 of 2: runs at most 5 more passes (this one included)"
      },
      {
        edgeId: "outer", source: "c", target: "a", maxPasses: 3, pass: 1, status: "running", remainingPasses: 3,
        message: "in pass 1 of 3: runs at most 3 more passes (this one included)"
      }
    ]);
    const replay = await client.fork(parent.id, { checkpointId: back.id });
    expect(replay.run.status).toBe("succeeded");
    expect(replay.run.steps.filter((step) => step.superstep > back.superstep && step.nodeId === "b")).toHaveLength(5);
  });
});

describe("the step limit on the bare-runner path (a fixture without an app)", () => {
  it("metadata.studioStepLimit replaces the fixture's maxSupersteps", async () => {
    const { definition, writer, reviewer, agents } = sample(null);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(writer).register(reviewer) });
    const workflow: AgentWorkflow = definition.workflow;
    const server = await startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow, runnerOptions: { runtime, agents, maxSupersteps: 64 } } });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const cut = await client.run({ input: "x", metadata: { studioStepLimit: 3 } });
    expect(cut.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 3 });
    const full = await client.run({ input: "x" });
    expect(full.stopReason?.message).toBe('Finished: loop "revise" hit 3 passes');
  });
});

describe("a decision inside a loop, through Studio", () => {
  it("a graph with an approval in a child workflow's own loop inside a loop is refused before any step, so no approval answers a pass", async () => {
    const calls: string[] = [];
    const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
      name: "step", description: "Record the call.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) { calls.push(String(input.id)); return { stop: false }; }
    })) });
    const step = (id: string) => ({ id, kind: "tool" as const, config: { tool: "step", arguments: { id } } });
    const child: AgentWorkflow = {
      id: "pay", name: "pay", entryNodeIds: ["in"], outputNodeId: "charge",
      nodes: [{ id: "in", kind: "input" }, { id: "approve", kind: "approval" }, step("charge")],
      // The child's own loop around the approval nests it in the parent's loop: no single pass names its decision.
      edges: [{ id: "in-approve", source: "in", target: "approve" }, { id: "approve-charge", source: "approve", target: "charge" },
        { id: "retry", source: "charge", target: "approve", loop: { until: { path: "output.content.stop", equals: true }, maxPasses: 2 } }]
    };
    const workflow: AgentWorkflow = {
      id: "charge-loop", name: "charge loop", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "payment", kind: "workflow", config: { workflow: child as unknown as JsonObject } }, step("review"), { id: "out", kind: "output" }],
      edges: [{ id: "in-payment", source: "in", target: "payment" }, { id: "payment-review", source: "payment", target: "review" },
        { id: "again", source: "review", target: "payment", loop: { until: { path: "output.content.stop", equals: true }, maxPasses: 3 } },
        { id: "review-out", source: "review", target: "out", kind: "fallback" }]
    };
    // A fixture graph is parsed when the server starts: core's validation refuses it there.
    await expect(startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow, runnerOptions: { runtime } } }))
      .rejects.toThrow(/Invalid AgentWorkflow:\n\$\.nodes\[1\]: "payment" is a workflow step inside the loop "again"/);
    // A project entry built in process skips that parse; its graph document shows the error, and a run is refused at the runner.
    const dir = workspace();
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const gated: StudioProjectEntry = { id: "gated", kind: "workflow", label: "gated", source: { module: "./entries/gated.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: { runtime } } } };
    const server = await startStudioServer({ project: { name: "gated", root: dir, source: "manifest", secretValues: [], entries: [gated] }, devStore });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const graph = await client.entryGraph("gated");
    expect(graph.issues.filter((issue) => issue.severity === "error").map((issue) => issue.message)).toEqual([
      '"payment" is a workflow step inside the loop "again" (payment → … → review), and its child workflow has an approval step ("payment/approve"). ' +
        "Its answer is kept by its id, so every pass would reuse the first one: put the step before or after the loop."
    ]);
    // (Studio answers the runner's refusal of this in-process entry as it answers any invalid graph there; a manifest entry is
    // refused when it loads, as invalid_graph, by the same parse as the fixture above.)
    const error = await refusal(client.run({ entry: "gated", input: "go" }));
    expect(error.message).toContain('"payment" is a workflow step inside the loop "again"');
    expect((await client.listRuns()).runs.filter((run) => run.status === "waiting" || run.status === "succeeded")).toEqual([]);
    expect(calls).toEqual([]);
  });
});
