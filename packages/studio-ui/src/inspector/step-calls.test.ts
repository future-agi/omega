// "LLM calls (N)" in the step view: the heading counts the list's own rows; Try this call opens only calls whose prompt
// was kept, in the order they began (the tools it offers are the server's starting point, try-call/try-request.ts).
import { describe, expect, it } from "vitest";
import type { StudioNodeCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { callsHeading, tryableCalls } from "./step-calls.js";

const model = (callId: string, kept = true): StudioNodeCall => ({ kind: "model", seq: 1, at: "t", call: {
  callId, model: "m", turn: 0, startedAt: null, durationMs: 1, usage: null, costUsd: null, toolCalls: [],
  content: kept ? { promptSource: "step-input", prompt: [], response: "" } : null
} });
const tool: StudioNodeCall = { kind: "tool", seq: 2, at: "t", call: {
  callId: "c1", toolName: "lookup_order", source: "model", tag: "read-only", status: "succeeded", startedAt: null, durationMs: 1, progress: [], error: null, arguments: {}
} };

describe("a step's calls in the step view", () => {
  it("heads an agent step's list LLM calls (N), with the tool calls they asked for; a tool step's Calls (N)", () => {
    expect(callsHeading("agent", [model("a"), tool, model("b")])).toBe("LLM calls (2) · and the 1 tool call they asked for");
    expect(callsHeading("agent", [model("a")])).toBe("LLM calls (1)");
    expect(callsHeading("tool", [tool])).toBe("Calls (1)");
    expect(["agent", "tool"].map((kind) => callsHeading(kind, undefined))).toEqual(["LLM calls", "Calls"]);
  });

  const node = (id: string, nodeId: string, kept: boolean, parentId: string | null = `step:${nodeId}:1`) => ({
    id, parentId, nodeId, occurrence: 1, status: "succeeded", startedAt: null, endedAt: null, offsetMs: null, durationMs: null,
    kind: "model", call: (model(id, kept) as Extract<StudioNodeCall, { kind: "model" }>).call,
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
  });
  const stepNode = (nodeId: string) => ({ id: `step:${nodeId}:1`, parentId: null, nodeId, kind: "step" });

  it("offers Try this call on the node's model calls whose prompt was kept, in order", () => {
    const tree = { nodes: [
      stepNode("draft"), node("m1", "draft", true), stepNode("reply"), node("m2", "reply", true), node("m3", "draft", false), node("m4", "draft", true)
    ] } as unknown as StudioTraceTree;
    expect(tryableCalls(tree, "draft").map((item) => item.call.callId)).toEqual(["m1", "m4"]);
  });

  it("never offers a call made inside a child workflow, even from a child node with the node's own id, nor one no step made", () => {
    // `research` ran a child whose agent step is also named `draft`; its call sits under Research, keeping its own node.
    const tree = { nodes: [
      stepNode("draft"), node("m1", "draft", true), stepNode("research"), node("m2", "draft", true, "step:research:1"), node("m3", "draft", true, null)
    ] } as unknown as StudioTraceTree;
    expect(tryableCalls(tree, "draft").map((item) => item.call.callId)).toEqual(["m1"]);
    expect(tryableCalls(tree, "research")).toEqual([]);
  });

  it("tells a child's call from the step's own by the run that made it, even when the child's node has the step's own id", () => {
    // `research` ran a child whose agent step is also named `research` (S2-TRACE minor): the child's call sits under
    // Research with the node `research`, as Research's own call does; only its run (`childRunId`) says it is the child's.
    const tree = { nodes: [
      stepNode("research"), { ...node("m5", "research", true), childRunId: "wr_child" }, node("m6", "research", true)
    ] } as unknown as StudioTraceTree;
    expect(tryableCalls(tree, "research").map((item) => item.call.callId)).toEqual(["m6"]);
  });

});
