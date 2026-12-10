// A turn that collects an answer sent in an earlier turn of the same thread: the collect node names the asking call
// from the earlier send the server read (read-ask-collections.ts), and the time from that send to the answer.

import { expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import {
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, type StudioContentLane, type StudioToolCall, type StudioTraceToolCall
} from "@omega/studio-protocol";
import { studioRunTotals } from "../summary/run-totals.js";
import { studioTraceTree, type StudioEarlierAskSends, type StudioTraceTreeInput } from "./trace-tree.js";

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const ASK = { status: "open" as const, agentName: "Travel Desk", agentId: "travel-desk", code: null, open: true, sent: 1, limit: 2, runId: null };
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };

function event(kind: string, ms: number, workflowRunId: string, extra: JsonObject = {}): JsonObject {
  return { kind, timestamp: at(ms), workflowId: "planner", workflowRunId, nodeId: "planner", ...extra };
}
const tool = (kind: string, ms: number, call: Partial<StudioToolCall>, workflowRunId = "wr_collecting") =>
  event(kind, ms, workflowRunId, { metadata: { toolCall: { callId: "c", toolName: "ask_agent_result", source: "model", tag: null, ...call } as unknown as JsonObject } });
const step = (kind: string, ms: number) => event(kind, ms, "wr_collecting", { step: { nodeId: "planner", status: "running" } });

/** The collecting turn: `collect-1` collects `handle`, started at 1 s and (when finished) done at 3 s. */
function collecting(contentLane: StudioContentLane, options: { finished?: boolean; before?: JsonObject[]; workflowRunId?: string } = {}) {
  const local = contentLane === "local";
  return [
    { kind: "workflow.started", timestamp: at(0), workflowId: "planner", workflowRunId: "wr_collecting" },
    step("workflow.step.started", 10),
    ...(options.before ?? []),
    tool("studio.tool.started", 1_000, { callId: "collect-1", ...(local ? { arguments: { askId: "handle" } } : {}) }, options.workflowRunId),
    ...(options.finished === false ? [] : [tool("studio.tool.finished", 3_000, {
      callId: "collect-1", durationMs: 2_000, ok: true, askId: "handle", ask: { ...ASK, status: "done", open: false },
      ...(local ? { result: { askId: "handle", answer: "Booked." } } : {})
    }, options.workflowRunId)])
  ].map((value, index) => ({ seq: index + 1, event: value as JsonObject }));
}
function tree(events: ReturnType<typeof collecting>, contentLane: StudioContentLane, extra: Partial<StudioTraceTreeInput> = {}, live = false) {
  const base = { runId: "collecting", events, waits: [], now: T0 + 4_000, pricedNow: () => false };
  const totals = studioRunTotals({ ...base, status: live ? "running" : "succeeded" });
  return studioTraceTree({ ...base, contentLane, steps: [], totals, ...extra });
}
const collectNode = (value: ReturnType<typeof tree>) =>
  value.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === "collect-1");
const earlier = (began: number | null): StudioEarlierAskSends => new Map([["handle", { callId: "ask-1", agentName: "Travel Desk", began }]]);

it.each(["local", "off"] as const)("names the earlier asking call and the time since it on the %s lane", (contentLane) => {
  const value = tree(collecting(contentLane), contentLane, { earlierSends: earlier(T0 - 60_000) });
  expect(collectNode(value)?.collection).toEqual({ callId: "ask-1", agentName: "Travel Desk", afterMs: 63_000 });
  if (contentLane === "off") expect(JSON.stringify(value)).not.toContain("handle");
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, value, document)).toEqual([]);
});

it("names the earlier asking call without a time when its start was not recorded", () => {
  const value = tree(collecting("local"), "local", { earlierSends: earlier(null) });
  expect(collectNode(value)?.collection).toEqual({ callId: "ask-1", agentName: "Travel Desk" });
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, value, document)).toEqual([]);
});

it("names the earlier asking call on a collect still running on the local lane", () => {
  const value = tree(collecting("local", { finished: false }), "local", { earlierSends: earlier(T0 - 60_000) }, true);
  expect(collectNode(value)).toMatchObject({ status: "running", collection: { callId: "ask-1", agentName: "Travel Desk" } });
  expect(collectNode(value)?.collection).not.toHaveProperty("afterMs");
});

it("prefers a send made in the same run over the earlier one", () => {
  const before = [
    tool("studio.tool.started", 200, { callId: "ask-local", toolName: "ask_agent" }),
    tool("studio.tool.finished", 400, { callId: "ask-local", toolName: "ask_agent", ok: true, askId: "handle", ask: ASK })
  ];
  const value = tree(collecting("off", { before }), "off", { earlierSends: earlier(T0 - 60_000) });
  expect(collectNode(value)?.collection).toEqual({ callId: "ask-local", agentName: "Travel Desk", afterMs: 2_800 });
});

it("gives no collection for a handle sent twice in the same run, whatever the earlier send", () => {
  const before = ["ask-a", "ask-b"].map((callId, i) =>
    tool("studio.tool.finished", 200 + i * 100, { callId, toolName: "ask_agent", ok: true, askId: "handle", ask: ASK }));
  const value = tree(collecting("off", { before }), "off", { earlierSends: earlier(T0 - 60_000) });
  expect(collectNode(value)).toBeDefined();
  expect(collectNode(value)).not.toHaveProperty("collection");
});

it("gives no collection when the earlier send was ambiguous", () => {
  const value = tree(collecting("off"), "off", { earlierSends: new Map([["handle", null]]) });
  expect(collectNode(value)).toBeDefined();
  expect(collectNode(value)).not.toHaveProperty("collection");
});

it("gives no earlier collection to a collect made in a nested child run", () => {
  const value = tree(collecting("off", { workflowRunId: "wr_child" }), "off", { earlierSends: earlier(T0 - 60_000) });
  expect(collectNode(value)).toMatchObject({ childRunId: "wr_child" });
  expect(collectNode(value)).not.toHaveProperty("collection");
});

it("gives the earlier collection to a top-level collect whose workflow run id differs from the turn's id", () => {
  const value = tree(collecting("off"), "off", { earlierSends: earlier(T0 - 60_000) });
  expect(value.runId).toBe("collecting");
  expect(collectNode(value)).not.toHaveProperty("childRunId");
  expect(collectNode(value)?.collection).toEqual({ callId: "ask-1", agentName: "Travel Desk", afterMs: 63_000 });
});

it.each(["local", "off"] as const)("builds the same %s-lane tree without earlier sends as with none found", (contentLane) => {
  const events = collecting(contentLane);
  const without = tree(events, contentLane);
  expect(tree(events, contentLane, { earlierSends: new Map() })).toEqual(without);
  expect(collectNode(without)).not.toHaveProperty("collection");
});
