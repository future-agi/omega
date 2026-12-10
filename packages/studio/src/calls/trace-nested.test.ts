// The trace tree and the run totals of turns whose workflow runs child workflows, through the real /studio/v1 routes in
// process (the verifier's round-2 finding 1): a call made inside a child workflow sits under the step of the turn that
// ran the child, keeping its own node, and no step is ever made up for it. Two entries:
// - `nested`, the Studio fixture's (input -> research [input -> echo (tool) -> deep [input -> note -> done] -> done]
//   -> final): its succeeded turn has the steps input, research and final, and echo_env sits under Research;
// - `fan-out`, four branches side by side after input: `left` runs a child whose agent node is named `final`, as the
//   turn's own last step is; `right` runs a child with a tool step and a grandchild with an agent step; `each` maps a
//   child with a tool step over two items; `twin` runs a child whose agent node is named `twin`, as the step that ran
//   it is (each child's call says its run, `childRunId`, so the page never takes it for the step's own). The branches are open at the same time, so only the child's start, stored
//   before its first call (`studio.subgraph`), can say which step ran it: the "only open step" fallback cannot.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep, workflowEdge
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken,
  type StudioRunTotals, type StudioRunView, type StudioTraceNode, type StudioTraceStep, type StudioTraceTree
} from "@omega/studio-protocol";
import { app as nestedApp, workflow as nested } from "../../fixtures/studio-fixture/entries/nested.ts";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_trace_nested_0000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MODEL = "nested-scripted-model";

const scripted = functionModel({
  id: MODEL,
  respond: async () => {
    await pause(120);
    return { content: "Checked.", usage: { inputTokens: 30, outputTokens: 4, totalTokens: 34 } };
  }
});
const lookup = tool({
  name: "lookup_note", description: "Return a note.", inputSchema: { topic: "string" },
  execute: async ({ topic }: { topic: string }) => { await pause(60); return { topic, note: "kept" }; }
});
const asker = agent({ id: "asker", name: "Asker", model: MODEL, instructions: "Check the input.", tools: [], memory: false });

// `left`'s child names its agent step `final`, as the turn's own last step is named.
const leftChild = defineWorkflow({ id: "left-child", name: "Left child", steps: [inputStep("input"), agentStep("final", asker), outputStep("done")] });
const grandchild = defineWorkflow({ id: "grandchild", name: "Grandchild", steps: [inputStep("input"), agentStep("ask", asker), outputStep("done")] });
const rightChild = defineWorkflow({
  id: "right-child", name: "Right child",
  steps: [inputStep("input"), toolStep("lookup", lookup, { arguments: { topic: "right" } }), subworkflowStep("deeper", grandchild), outputStep("done")]
});
const itemChild = defineWorkflow({
  id: "item-child", name: "Item child", steps: [inputStep("input"), toolStep("look", lookup, { arguments: { topic: "item" } }), outputStep("done")]
});
// `twin`'s child names its agent step `twin`, as the step of the turn that runs it is named.
const twinChild = defineWorkflow({ id: "twin-child", name: "Twin child", steps: [inputStep("input"), agentStep("twin", asker), outputStep("done")] });
const fanOut = defineWorkflow({
  id: "fan-out", name: "Fan out",
  steps: [
    inputStep("input"),
    subworkflowStep("left", leftChild, { label: "Left" }),
    subworkflowStep("right", rightChild, { label: "Right" }),
    mapStep("each", itemChild, { label: "Each", inputFrom: "input.items" }),
    subworkflowStep("twin", twinChild, { label: "Twin" }),
    outputStep("final", { label: "Answer" })
  ],
  edges: [
    workflowEdge("input", "left"), workflowEdge("input", "right"), workflowEdge("input", "each"), workflowEdge("input", "twin"),
    workflowEdge("left", "final"), workflowEdge("right", "final"), workflowEdge("each", "final"), workflowEdge("twin", "final")
  ]
});

let server: StudioServerHandle;
let devStore: StudioDevStore;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-trace-nested-"));
  const fanApp = createOmega({ providers: [scripted], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "trace-nested-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [
      {
        id: "nested", kind: "workflow", label: "Nested", source: { module: "./entries/nested.ts", export: "workflow" },
        body: loadWorkflowEntry(nested, { module: { app: nestedApp }, where: "./entries/nested.ts#workflow" })
      },
      {
        id: "fan-out", kind: "workflow", label: "Fan out", source: { module: "./entries/fan-out.ts", export: "workflow" },
        body: loadWorkflowEntry(fanOut, { module: { app: fanApp }, where: "./entries/fan-out.ts#workflow" })
      }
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

async function get<T>(route: string): Promise<T> {
  const response = await fetch(server.url + route);
  expect(response.status, route).toBe(200);
  return await response.json() as T;
}

async function turn(entry: string, input: unknown): Promise<{ view: StudioRunView; tree: StudioTraceTree; totals: StudioRunTotals }> {
  const response = await fetch(`${server.url}/studio/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry, input }) });
  const view = await response.json() as StudioRunView;
  expect(response.status, JSON.stringify(view).slice(0, 400)).toBe(200);
  expect(view.status, JSON.stringify(view).slice(0, 600)).toBe("succeeded");
  const tree = await get<StudioTraceTree>(`/studio/v1/runs/${view.id}/trace-tree`);
  const totals = await get<StudioRunTotals>(`/studio/v1/runs/${view.id}/totals`);
  return { view, tree, totals };
}

const stepsOf = (tree: StudioTraceTree) => tree.nodes.filter((node): node is StudioTraceStep => node.kind === "step");
const inside = (tree: StudioTraceTree, nodeId: string): StudioTraceNode[] => {
  const step = stepsOf(tree).find((node) => node.nodeId === nodeId)!;
  return tree.nodes.filter((node) => node.parentId === step.id);
};
const callName = (node: StudioTraceNode) => (node.kind === "tool" ? `tool ${node.call.toolName} @${node.nodeId}` : node.kind === "model" ? `model @${node.nodeId}` : node.kind);

/** What every turn's tree and totals must say: the run record's steps, each started and ended, the same rows in both. */
function expectNoStepMadeUp(view: StudioRunView, tree: StudioTraceTree, totals: StudioRunTotals): void {
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
  const steps = stepsOf(tree);
  expect(steps.map((step) => step.nodeId).sort()).toEqual(view.steps.map((step) => step.nodeId).sort());
  for (const step of steps) {
    expect([step.nodeId, step.status, step.startedAt !== null, step.endedAt !== null]).toEqual([step.nodeId, "succeeded", true, true]);
  }
  expect(tree.nodes.some((node) => node.status === "interrupted")).toBe(false);
  expect(totals.steps.map((row) => [row.nodeId, row.occurrence])).toEqual(steps.map((step) => [step.nodeId, step.occurrence]));
  expect(totals.steps.every((row) => row.startedAt !== null && row.status === "succeeded")).toBe(true);
  // Every call has its step: the rows add up to the run.
  expect(totals.steps.reduce((sum, row) => sum + row.modelCalls, 0)).toBe(totals.modelCalls);
  expect(totals.steps.reduce((sum, row) => sum + row.toolCalls, 0)).toBe(totals.toolCalls);
  expect(tree.nodes.filter((node) => node.kind !== "step" && node.kind !== "wait").every((node) => node.parentId !== null)).toBe(true);
}

describe("a turn that runs child workflows: their calls nest under the step that ran them, and no step is made up", () => {
  it("nested (the fixture): input, research and final; echo_env under Research with its own node; Done everywhere", async () => {
    const { view, tree, totals } = await turn("nested", { name: "Ada" });
    expectNoStepMadeUp(view, tree, totals);
    expect(stepsOf(tree).map((step) => step.nodeId)).toEqual(["input", "research", "final"]);
    expect(inside(tree, "research").map(callName)).toEqual(["tool echo_env @echo"]);
    expect(inside(tree, "research")[0]!.status).toBe("succeeded");
    expect(totals.steps.find((row) => row.nodeId === "research")!.toolCalls).toBe(1);
  }, 60_000);

  it("fan-out: four branches side by side, each child's calls under its own branch, a grandchild's under the branch", async () => {
    const { view, tree, totals } = await turn("fan-out", { items: ["a", "b"] });
    expectNoStepMadeUp(view, tree, totals);
    const [left, right, each] = ["left", "right", "each"].map((nodeId) => stepsOf(tree).find((step) => step.nodeId === nodeId)!);
    // The branches were open at the same time: the child's start, not "the only open step", placed every call.
    const ends = (step: StudioTraceStep) => step.offsetMs! + step.durationMs!;
    expect(left!.offsetMs!).toBeLessThan(ends(right!));
    expect(right!.offsetMs!).toBeLessThan(ends(left!));
    expect(each!.offsetMs!).toBeLessThan(Math.min(ends(left!), ends(right!)));
    // `left`'s child step named `final` made its model call under Left, never under the turn's own Final.
    expect(inside(tree, "left").map(callName)).toEqual(["model @final"]);
    expect(inside(tree, "final")).toEqual([]);
    expect(inside(tree, "right").map(callName)).toEqual(["tool lookup_note @lookup", "model @ask"]);
    expect(inside(tree, "each").map(callName)).toEqual(["tool lookup_note @look", "tool lookup_note @look"]);
    const row = (nodeId: string) => totals.steps.find((item) => item.nodeId === nodeId)!;
    expect([row("left").modelCalls, row("right").modelCalls, row("right").toolCalls, row("each").toolCalls, row("final").modelCalls]).toEqual([1, 1, 1, 2, 0]);
    expect(row("twin").modelCalls).toBe(1);
    expect(totals.modelCalls).toBe(3);
    // Each step's tokens and cost in the tree are its totals row's.
    for (const step of stepsOf(tree)) expect([step.modelCalls, step.toolCalls, step.tokens.total]).toEqual([row(step.nodeId).modelCalls, row(step.nodeId).toolCalls, row(step.nodeId).tokens.total]);
    // Every call here was made inside a child workflow and says its run, even `twin`'s, whose node is its step's own id;
    // the page tells a child's call by it, never by its node (S2-TRACE minor).
    expect(inside(tree, "twin").map(callName)).toEqual(["model @twin"]);
    const childRuns = tree.nodes.filter((node) => node.kind === "model" || node.kind === "tool").map((node) => (node as { childRunId?: string }).childRunId);
    expect(childRuns.length).toBe(6);
    expect(childRuns.every((run) => typeof run === "string" && run !== "" && run !== view.id)).toBe(true);
    // Try this call tries the calls of the turn's own steps: a child's agent is declared in the child's graph, so a try
    // here would send another agent. Both the start and the try refuse it, in words.
    for (const childCall of [inside(tree, "left")[0]!, inside(tree, "twin")[0]!]) {
      for (const method of ["GET", "POST"] as const) {
        const response = await fetch(`${server.url}/studio/v1/runs/${view.id}/calls/${encodeURIComponent(childCall.id)}/try`,
          method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: "{}" });
        const body = await response.json() as { error: { code: string; message: string } };
        expect([method, response.status, body.error.code]).toEqual([method, 409, "entry_unavailable"]);
        expect(body.error.message).toBe("This call was made inside a child workflow. Try this call tries the calls of this turn's own steps.");
      }
    }
  }, 60_000);
});
