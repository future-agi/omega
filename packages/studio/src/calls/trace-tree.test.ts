// The trace tree as a pure fold (trace-tree.ts) over a recorded event log: two agent steps that ran side by side, each
// a model -> tool -> model loop, a writer after them, a person's approval and a priced and an unpriced call. Every
// step's tokens and cost are its totals row's, the calls inside add up to it, offsets are measured from the turn's first
// event, parallel steps start at the same offset, and nothing open is called running once the run is not live.

import { describe, expect, it } from "vitest";
import type { AgentWorkflowStepResult, JsonObject } from "@omega/core";
import {
  STUDIO_TRACE_TREE_COMPONENT_SCHEMAS, STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema,
  type StudioModelCall, type StudioRunStatus, type StudioToolCall, type StudioTraceModelCall, type StudioTraceStep, type StudioTraceToolCall
} from "@omega/studio-protocol";
import { studioRunTotals } from "../summary/run-totals.js";
import { studioTraceTree, type StudioTraceWaitInput } from "./trace-tree.js";

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 2 };

function event(kind: string, ms: number, nodeId: string | undefined, extra: JsonObject = {}): JsonObject {
  return { kind, timestamp: at(ms), workflowId: "research", workflowRunId: "wr_1", traceId: "tr_1", ...(nodeId === undefined ? {} : { nodeId }), ...extra };
}
function model(callId: string, sentMs: number, durationMs: number, usage: StudioModelCall["usage"], costUsd: number | null, toolCalls: StudioModelCall["toolCalls"] = []): StudioModelCall {
  return {
    callId, model: costUsd === null ? "openrouter:google/gemini-3.5-flash" : "vertex:gemini-3.5-flash", turn: 0, startedAt: at(sentMs), durationMs, usage,
    costUsd, ...(costUsd === null ? {} : { price: PRICE }), toolCalls,
    content: { promptSource: "step-input", prompt: [{ role: "system", content: "Find numbers." }, { role: "user", content: "Why are refunds up?" }], response: "" }
  };
}
const called = (ms: number, nodeId: string, call: StudioModelCall) => event("studio.model.called", ms, nodeId, { metadata: { modelCall: call as unknown as JsonObject } });
const tool = (kind: string, ms: number, nodeId: string, call: Partial<StudioToolCall>) => event(kind, ms, nodeId, {
  metadata: { toolCall: { callId: "c", toolName: "acme_numbers", source: "model", tag: "read-only", ...call } as unknown as JsonObject }
});
const step = (kind: string, ms: number, nodeId: string, status: string) => event(kind, ms, nodeId, { step: { nodeId, status } });

const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output });

/** The recorded run: input, then numbers and policies side by side (both start at 10 ms), an approval, then the writer. */
function research(options: { readonly writerOpen?: boolean } = {}) {
  const events: JsonObject[] = [
    event("workflow.started", 0, undefined),
    step("workflow.step.started", 10, "numbers", "running"),
    step("workflow.step.started", 10, "policies", "running"),
    called(200, "numbers", model("model_n_0", 20, 180, usage(100, 10), 0.00012, [{ id: "n1", name: "acme_numbers" }])),
    tool("studio.tool.started", 205, "numbers", { callId: "n1", arguments: { metrics: [] } }),
    tool("studio.tool.finished", 215, "numbers", { callId: "n1", ok: true, durationMs: 10, result: { refunds: 41 } }),
    called(400, "numbers", model("model_n_1", 220, 180, usage(140, 30), 0.0002)),
    step("workflow.step.finished", 401, "numbers", "succeeded"),
    called(250, "policies", model("model_p_0", 20, 230, usage(90, 8), null, [{ id: "p1", name: "acme_docs" }])),
    tool("studio.tool.started", 255, "policies", { callId: "p1", toolName: "acme_docs", arguments: { topics: ["refunds"] } }),
    tool("studio.tool.finished", 260, "policies", { callId: "p1", toolName: "acme_docs", ok: false, durationMs: 5, error: "docs index is offline" }),
    called(500, "policies", model("model_p_1", 262, 238, null, null)),
    step("workflow.step.finished", 501, "policies", "succeeded"),
    step("workflow.step.started", 1600, "writer", "running"),
    ...(options.writerOpen === true ? [] : [
      called(1900, "writer", model("model_w_0", 1610, 290, usage(300, 60), 0.0006)),
      step("workflow.step.finished", 1901, "writer", "succeeded"),
      event("workflow.finished", 1902, undefined)
    ])
  ];
  const records: AgentWorkflowStepResult[] = [
    { nodeId: "numbers", kind: "agent", status: "succeeded", superstep: 1, startedAt: at(10), endedAt: at(401), input: "Why are refunds up?", output: { content: "Refunds: 41" } },
    { nodeId: "policies", kind: "agent", status: "succeeded", superstep: 1, startedAt: at(10), endedAt: at(501), input: "Why are refunds up?", output: { content: "Policy says 30 days" } },
    { nodeId: "writer", kind: "agent", status: "succeeded", superstep: 2, startedAt: at(1600), endedAt: at(1901), input: "Question: …", output: { content: "Refunds are up." } }
  ];
  const waits: StudioTraceWaitInput[] = [
    { id: "int_1", kind: "approval", nodeId: "writer", label: "Write the answer", since: at(510), until: at(1590), decision: "approve", withdrawn: false }
  ];
  return { events: events.map((value, index) => ({ seq: index + 1, event: value })), records, waits };
}

function treeOf(status: StudioRunStatus, options: { readonly writerOpen?: boolean; readonly now?: number } = {}) {
  const { events, records, waits } = research(options);
  const now = options.now ?? T0 + 5_000;
  const pricedNow = (name: string) => name.startsWith("vertex:");
  const totals = studioRunTotals({ runId: "run_1", status, events, waits: waits.map((wait) => ({ since: wait.since, until: wait.until, nodeId: wait.nodeId })), now, pricedNow });
  const tree = studioTraceTree({ runId: "run_1", contentLane: "local", events, steps: records, waits, totals, now, pricedNow });
  return { tree, totals };
}

const steps = (tree: ReturnType<typeof treeOf>["tree"]) => tree.nodes.filter((node): node is StudioTraceStep => node.kind === "step");
const inside = (tree: ReturnType<typeof treeOf>["tree"], stepId: string) => tree.nodes.filter((node) => node.parentId === stepId);

describe("the trace tree of a recorded turn", () => {
  it("lists each step, then the calls made inside it in the order they began, and the wait for a person in time order", () => {
    const { tree } = treeOf("succeeded");
    expect(tree.nodes.map((node) => `${node.kind}:${node.kind === "model" ? node.call.callId : node.kind === "tool" ? node.call.callId : node.nodeId}`)).toEqual([
      "step:numbers", "model:model_n_0", "tool:n1", "model:model_n_1",
      "step:policies", "model:model_p_0", "tool:p1", "model:model_p_1",
      "wait:writer",
      "step:writer", "model:model_w_0"
    ]);
    for (const node of tree.nodes) {
      if (node.kind === "step" || node.kind === "wait") expect(node.parentId).toBeNull();
      else expect(node.parentId).toBe(`step:${node.nodeId}:1`);
    }
  });

  it("places an untimed model response before its tool and a later failed request", () => {
    const events = [
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 10, "numbers", "running"),
      called(200, "numbers", { ...model("first", 20, 180, null, null), startedAt: null, durationMs: null }),
      tool("studio.tool.started", 200, "numbers", { callId: "probe" }),
      tool("studio.tool.finished", 215, "numbers", { callId: "probe", ok: true, durationMs: 15 }),
      called(240, "numbers", { ...model("last", 215, 25, null, null), status: "failed", content: null }),
      step("workflow.step.failed", 241, "numbers", "failed"),
      event("workflow.failed", 242, undefined)
    ].map((value, index) => ({ seq: index + 1, event: value }));
    const base = { runId: "run_1", events, waits: [], now: T0 + 242, pricedNow: () => false };
    const totals = studioRunTotals({ ...base, status: "failed" });
    const tree = studioTraceTree({ ...base, contentLane: "off", steps: [], totals });
    expect(inside(tree, "step:numbers:1").map(({ id }) => id)).toEqual(["first", "tool:probe", "last"]);
    expect(tree.nodes.find(({ id }) => id === "first")).toMatchObject({ startedAt: null, offsetMs: null, durationMs: null });
  });

  it("measures every start from the turn's first event: steps that ran side by side start at the same offset", () => {
    const { tree } = treeOf("succeeded");
    const [numbers, policies, writer] = steps(tree);
    expect(numbers!.offsetMs).toBe(10);
    expect(policies!.offsetMs).toBe(10);
    expect(writer!.offsetMs).toBe(1600);
    const first = inside(tree, numbers!.id)[0] as StudioTraceModelCall;
    expect(first.offsetMs).toBe(20);
    expect(first.durationMs).toBe(180);
    const used = inside(tree, numbers!.id)[1] as StudioTraceToolCall;
    expect([used.offsetMs, used.durationMs, used.endedAt]).toEqual([205, 10, at(215)]);
    expect(numbers!.durationMs).toBe(391);
  });

  it("gives each step its totals row's tokens and cost, and the calls inside a step add up to them", () => {
    const { tree, totals } = treeOf("succeeded");
    steps(tree).forEach((node, index) => {
      const row = totals.steps[index]!;
      expect([node.nodeId, node.occurrence]).toEqual([row.nodeId, row.occurrence]);
      expect(node.tokens).toEqual(row.tokens);
      expect(node.cost).toEqual(row.cost);
      const calls = inside(tree, node.id).filter((child): child is StudioTraceModelCall => child.kind === "model");
      expect(calls.reduce((sum, call) => sum + call.tokens.total, 0)).toBe(node.tokens.total);
      expect(calls.length).toBe(node.modelCalls);
    });
    expect([tree.modelCalls, tree.toolCalls, tree.tokens.total]).toEqual([totals.modelCalls, totals.toolCalls, totals.tokens.total]);
    expect(tree.agentMs + tree.humanWaitMs + tree.idleMs).toBe(tree.wallMs);
  });

  it("says why a call is not priced: no price for its model, or no token counts", () => {
    const { tree } = treeOf("succeeded");
    const byId = (id: string) => tree.nodes.find((node) => node.id === id) as StudioTraceModelCall;
    expect(byId("model_n_0").cost).toEqual({ usd: 0.00012, pricedCalls: 1, unpriced: [] });
    expect(byId("model_p_0").cost.unpriced).toEqual([{ model: "openrouter:google/gemini-3.5-flash", calls: 1, reason: "no-price", pricedNow: false }]);
    expect(byId("model_p_1").cost.unpriced[0]!.reason).toBe("no-usage");
    expect(byId("model_p_1").tokens.reportedCalls).toBe(0);
  });

  it("keeps a tool call's error in place, its arguments and result, and a step's input and output from its record", () => {
    const { tree } = treeOf("succeeded");
    const failed = tree.nodes.find((node) => node.id === "tool:p1") as StudioTraceToolCall;
    expect([failed.status, failed.call.error, failed.call.arguments]).toEqual(["failed", "docs index is offline", { topics: ["refunds"] }]);
    const ok = tree.nodes.find((node) => node.id === "tool:n1") as StudioTraceToolCall;
    expect(ok.call.result).toEqual({ refunds: 41 });
    const [numbers] = steps(tree);
    expect([numbers!.nodeKind, numbers!.input, numbers!.output]).toEqual(["agent", "Why are refunds up?", { content: "Refunds: 41" }]);
  });

  it("shows a person's wait as its own node, decided, never inside a step's agent time", () => {
    const { tree } = treeOf("succeeded");
    const wait = tree.nodes.find((node) => node.kind === "wait")!;
    expect(wait).toMatchObject({ status: "waited", offsetMs: 510, durationMs: 1080, waitKind: "approval", decision: "approve", withdrawn: false });
    expect(tree.humanWaitMs).toBe(1080);
  });

  it("while the run is live, an open step runs to now; once it is not live, an open step is interrupted, never running", () => {
    const live = treeOf("running", { writerOpen: true, now: T0 + 2_000 }).tree;
    const writer = steps(live).find((node) => node.nodeId === "writer")!;
    expect([writer.status, writer.endedAt, writer.durationMs]).toEqual(["running", null, 400]);
    const stopped = treeOf("interrupted", { writerOpen: true, now: T0 + 2_000 }).tree;
    expect(steps(stopped).find((node) => node.nodeId === "writer")!.status).toBe("interrupted");
    expect(stopped.nodes.some((node) => node.status === "running")).toBe(false);
  });

  it("keeps a tool call that waits for a person under its step, not started, with its tag; once it runs or is decided, no stand-in", () => {
    const { events, records } = research({ writerOpen: true });
    const pending: StudioTraceWaitInput = {
      id: "int_t", kind: "tool", nodeId: "writer", label: "write_file", since: at(1700), until: null, decision: null, withdrawn: false,
      tool: { callId: "w1", toolName: "write_file", tag: "destructive", arguments: { path: "notes.md" } }
    };
    const build = (status: StudioRunStatus, waits: StudioTraceWaitInput[], logged = events) => {
      const now = T0 + 2_000;
      const pricedNow = () => false;
      const totals = studioRunTotals({ runId: "run_1", status, events: logged, waits: waits.map((wait) => ({ since: wait.since, until: wait.until, nodeId: wait.nodeId })), now, pricedNow });
      return studioTraceTree({ runId: "run_1", contentLane: "local", events: logged, steps: records, waits, totals, now, pricedNow });
    };
    const waiting = build("waiting", [pending]);
    const writer = steps(waiting).find((node) => node.nodeId === "writer")!;
    const call = waiting.nodes.find((node) => node.id === "tool:w1") as StudioTraceToolCall;
    expect(call).toMatchObject({ parentId: writer.id, status: "waiting", startedAt: null, offsetMs: null, durationMs: null });
    expect([call.call.toolName, call.call.tag, call.call.status, call.call.arguments]).toEqual(["write_file", "destructive", "waiting", { path: "notes.md" }]);
    // It sits after the writer's step row, and the wait is its own node (a person's time).
    expect(waiting.nodes.indexOf(call)).toBeGreaterThan(waiting.nodes.indexOf(writer));
    expect(waiting.nodes.find((node) => node.kind === "wait")).toMatchObject({ status: "waiting", label: "write_file" });
    expect(waiting.toolCalls).toBe(2);
    // The run stopped under it: it never ran, and nothing is said to be running or waiting.
    const stopped = build("interrupted", [pending]);
    expect(stopped.nodes.find((node) => node.id === "tool:w1")!.status).toBe("interrupted");
    // A wait in a node with no step recorded makes no step up.
    const nowhere = build("waiting", [{ ...pending, nodeId: "ghost" }]);
    expect(nowhere.nodes.filter((node) => node.nodeId === "ghost").map((node) => node.kind), "only the wait itself").toEqual(["wait"]);
    // Decided: no stand-in. Ran: its own events are the row, once.
    expect(build("running", [{ ...pending, until: at(1800), decision: "approve" }]).nodes.some((node) => node.id === "tool:w1")).toBe(false);
    const ran = [...events, { seq: 99, event: tool("studio.tool.started", 1810, "writer", { callId: "w1", toolName: "write_file", tag: "destructive", arguments: { path: "notes.md" } }) }];
    const once = build("waiting", [pending], ran).nodes.filter((node) => node.id === "tool:w1");
    expect(once.map((node) => node.status)).toEqual(["running"]);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, waiting, document)).toEqual([]);
  });

  it("matches the OpenAPI schema of the trace tree", () => {
    const { tree } = treeOf("succeeded");
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(Object.keys(STUDIO_TRACE_TREE_COMPONENT_SCHEMAS).every((name) => name in STUDIO_COMPONENT_SCHEMAS)).toBe(true);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
  });
});

// The verifier's round-2 finding 1: a child workflow's call made up a step of its own (`step:echo:1`, never started,
// "interrupted" on a turn that succeeded). Calls are now placed by the one path the totals use (summary/call-steps.ts).
describe("the trace tree of a turn that runs child workflows", () => {
  const CHILD = "wr_child";
  const childStarted = (ms: number, child: string, parentRun: string, parentNode: string, ns: string[]) => event("studio.subgraph", ms, undefined, {
    metadata: { ns, event: { kind: "workflow.started", timestamp: at(ms), workflowRunId: child, parentWorkflowRunId: parentRun, parentNodeId: parentNode } }
  });
  const inChild = (value: JsonObject, run = CHILD): JsonObject => ({ ...value, workflowRunId: run });
  const build = (logged: JsonObject[], status: StudioRunStatus = "succeeded") => {
    const events = logged.map((value, index) => ({ seq: index + 1, event: value }));
    const now = T0 + 5_000;
    const pricedNow = () => true;
    const totals = studioRunTotals({ runId: "run_1", status, events, waits: [], now, pricedNow });
    const tree = studioTraceTree({ runId: "run_1", contentLane: "local", events, steps: [], waits: [], totals, now, pricedNow });
    // The tree's steps are the totals' rows, one for one (the tree reads each step's figures by position).
    expect(steps(tree).map((node) => [node.nodeId, node.occurrence])).toEqual(totals.steps.map((row) => [row.nodeId, row.occurrence]));
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
    return { tree, totals };
  };
  const nestedTurn = (options: { readonly started?: boolean } = {}): JsonObject[] => [
    event("workflow.started", 0, undefined),
    step("workflow.step.started", 1, "input", "running"), step("workflow.step.finished", 2, "input", "succeeded"),
    step("workflow.step.started", 5, "research", "running"),
    ...(options.started === false ? [] : [childStarted(6, CHILD, "wr_1", "research", ["research"])]),
    inChild(tool("studio.tool.started", 8, "echo", { callId: "e1", toolName: "echo_env", source: "node" })),
    inChild(tool("studio.tool.finished", 9, "echo", { callId: "e1", toolName: "echo_env", source: "node", ok: true, durationMs: 1 })),
    step("workflow.step.finished", 19, "research", "succeeded"),
    step("workflow.step.started", 21, "final", "running"), step("workflow.step.finished", 21, "final", "succeeded"),
    event("workflow.finished", 23, undefined)
  ];

  it("the fixture's nested turn: input, research and final, and echo_env under Research keeping its own node; nothing interrupted", () => {
    const { tree, totals } = build(nestedTurn());
    expect(steps(tree).map((node) => [node.nodeId, node.status, node.startedAt !== null])).toEqual([
      ["input", "succeeded", true], ["research", "succeeded", true], ["final", "succeeded", true]
    ]);
    const echo = tree.nodes.find((node) => node.id === "tool:e1") as StudioTraceToolCall;
    expect([echo.parentId, echo.nodeId, echo.status, echo.offsetMs]).toEqual(["step:research:1", "echo", "succeeded", 8]);
    expect(tree.nodes.some((node) => node.status === "interrupted")).toBe(false);
    expect(totals.steps.find((row) => row.nodeId === "research")!.toolCalls).toBe(1);
  });

  it("with the child's start not stored, the only step open at this level ran it", () => {
    const { tree } = build(nestedTurn({ started: false }));
    expect(steps(tree).map((node) => node.nodeId)).toEqual(["input", "research", "final"]);
    expect(tree.nodes.find((node) => node.id === "tool:e1")!.parentId).toBe("step:research:1");
  });

  it("branches side by side: each child's calls under the step that started it, a grandchild's under its grandparent's step", () => {
    const { tree, totals } = build([
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 5, "left", "running"), step("workflow.step.started", 5, "right", "running"),
      childStarted(6, "wr_left", "wr_1", "left", ["left"]), childStarted(6, "wr_right", "wr_1", "right", ["right"]),
      childStarted(7, "wr_deep", "wr_right", "deeper", ["right", "deeper"]),
      // Both children name a step `final`, as the turn's own last step is named.
      inChild(called(40, "final", model("model_r", 10, 30, usage(10, 2), 0.00001)), "wr_deep"),
      inChild(called(45, "final", model("model_l", 12, 33, usage(20, 4), 0.00002)), "wr_left"),
      step("workflow.step.finished", 50, "left", "succeeded"), step("workflow.step.finished", 50, "right", "succeeded"),
      step("workflow.step.started", 51, "final", "running"), step("workflow.step.finished", 52, "final", "succeeded"),
      event("workflow.finished", 53, undefined)
    ]);
    expect(steps(tree).map((node) => node.nodeId)).toEqual(["left", "right", "final"]);
    expect(inside(tree, "step:left:1").map((node) => node.id)).toEqual(["model_l"]);
    expect(inside(tree, "step:right:1").map((node) => node.id)).toEqual(["model_r"]);
    expect(inside(tree, "step:final:1")).toEqual([]);
    expect(totals.steps.map((row) => [row.nodeId, row.modelCalls, row.tokens.total])).toEqual([["left", 1, 24], ["right", 1, 12], ["final", 0, 0]]);
  });

  it("a child's call says the run that made it, even when its node has the id of the step that ran the child; the turn's own say none", () => {
    const { tree } = build([
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 5, "left", "running"),
      childStarted(6, "wr_left", "wr_1", "left", ["left"]),
      // The child names its agent step `left`, as the step of the turn that ran it is named (S2-TRACE minor).
      inChild(called(40, "left", model("model_child", 10, 30, usage(10, 2), 0.00001)), "wr_left"),
      inChild(tool("studio.tool.started", 41, "left", { callId: "t1" }), "wr_left"),
      inChild(tool("studio.tool.finished", 42, "left", { callId: "t1", ok: true, durationMs: 1 }), "wr_left"),
      step("workflow.step.finished", 50, "left", "succeeded"),
      step("workflow.step.started", 51, "writer", "running"),
      called(60, "writer", model("model_own", 52, 8, usage(5, 1), 0.00001)),
      step("workflow.step.finished", 61, "writer", "succeeded"),
      event("workflow.finished", 62, undefined)
    ]);
    const calls = tree.nodes.filter((node): node is StudioTraceModelCall | StudioTraceToolCall => node.kind === "model" || node.kind === "tool");
    expect(calls.map((node) => [node.id, node.parentId, node.nodeId, node.childRunId])).toEqual([
      ["model_child", "step:left:1", "left", "wr_left"], ["tool:t1", "step:left:1", "left", "wr_left"], ["model_own", "step:writer:1", "writer", undefined]
    ]);
    expect("childRunId" in calls[2]!, "the turn's own call carries no childRunId at all").toBe(false);
  });

  it("a call no step of this turn made sits at the turn's level, its own node, and no step is made up", () => {
    const { tree, totals } = build([
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 5, "left", "running"), step("workflow.step.started", 5, "right", "running"),
      // A child's call whose start was not stored, with two steps open: nobody can say which ran it.
      inChild(called(40, "ask", model("model_x", 10, 30, usage(10, 2), 0.00001)), "wr_unknown"),
      // A call of this level's run in a node that never started here.
      called(48, "ghost", model("model_g", 46, 2, usage(1, 1), 0.00001)),
      step("workflow.step.finished", 50, "left", "succeeded"), step("workflow.step.finished", 50, "right", "succeeded"),
      event("workflow.finished", 53, undefined)
    ]);
    expect(steps(tree).map((node) => node.nodeId)).toEqual(["left", "right"]);
    const loose = tree.nodes.filter((node) => node.kind === "model");
    expect(loose.map((node) => [node.id, node.parentId, node.nodeId])).toEqual([["model_x", null, "ask"], ["model_g", null, "ghost"]]);
    expect([tree.modelCalls, totals.steps.reduce((sum, row) => sum + row.modelCalls, 0)]).toEqual([2, 0]);
  });
});

it.each([
  ["local", false, true], ["local", true, true], ["off", false, true], ["off", true, true], ["local", false, false]
] as const)("projects the original ask on the %s lane (finished=%s, matching=%s)", (contentLane, finished, matching) => {
  const handle = "opaque-handle";
  const askId = matching ? handle : "different-handle";
  const ask = { status: "timed_out" as const, agentName: "Travel Desk", agentId: "travel-desk", code: "ask_timeout", open: true, sent: 1, limit: 2, runId: null };
  const events = [
    event("workflow.started", 0, undefined),
    step("workflow.step.started", 10, "planner", "running"),
    tool("studio.tool.started", 100, "planner", { callId: "ask-1", toolName: "ask_agent" }),
    tool("studio.tool.finished", 3100, "planner", { callId: "ask-1", toolName: "ask_agent", durationMs: 3000, ask, ok: true,
      ...(contentLane === "local" ? { result: { askId: handle } } : { askId: handle }) }),
    tool("studio.tool.started", 5000, "planner", { callId: "collect-1", toolName: "ask_agent_result",
      ...(contentLane === "local" ? { arguments: { askId } } : { askId }) }),
    ...(finished ? [tool("studio.tool.finished", 14400, "planner", { callId: "collect-1", toolName: "ask_agent_result", durationMs: 9400,
      ask: { ...ask, status: "done", open: false, code: null }, ok: true, askId })] : []),
  ].map((value, index) => ({ seq: index + 1, event: value }));
  const base = { runId: "run_1", events, waits: [], now: T0 + 14401, pricedNow: () => false };
  const totals = studioRunTotals({ ...base, status: "running" });
  const tree = studioTraceTree({ ...base, contentLane, steps: [], totals });
  const collect = tree.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === "collect-1");
  expect(collect).toBeDefined();
  expect(collect).toHaveProperty("call.status", finished ? "succeeded" : "running");
  expect(collect?.collection).toEqual(matching
    ? { callId: "ask-1", agentName: "Travel Desk", ...(finished ? { afterMs: 14300 } : {}) } : undefined);
  if (contentLane === "off") expect(JSON.stringify(tree)).not.toContain(handle);
  const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
});

it.each(["local", "off"] as const)("projects a handle-only finish for inspection on the %s lane", (contentLane) => {
  const ask = { status: "timed_out" as const, agentName: "Travel Desk", agentId: "travel-desk", code: "ask_timeout", open: true, sent: 1, limit: 2, runId: null };
  const events = [
    event("workflow.started", 0, undefined),
    step("workflow.step.started", 10, "planner", "running"),
    tool("studio.tool.finished", 3100, "planner", { callId: "send-1", toolName: "ask_agent", ask, ok: true, askId: "ask_exact" })
  ].map((value, index) => ({ seq: index + 1, event: value }));
  const base = { runId: "run_1", events, waits: [], now: T0 + 3101, pricedNow: () => false };
  const totals = studioRunTotals({ ...base, status: "running" });
  const tree = studioTraceTree({ ...base, contentLane, steps: [], totals });
  const sender = tree.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === "send-1");
  expect(sender?.call).toMatchObject({ ask, status: "succeeded" });
  expect(sender?.call).not.toHaveProperty("result");
  if (contentLane === "local") expect(sender?.call).toHaveProperty("askId", "ask_exact");
  else expect(JSON.stringify(tree)).not.toContain("ask_exact");
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
});
