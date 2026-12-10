// Tool approval wait nodes in the trace tree carry the `callId` of the tool call they ask about, matching the
// corresponding tool node and validating against the strict trace-tree JSON Schema.

import { describe, expect, it } from "vitest";
import type { AgentWorkflowStepResult, JsonObject } from "@omega/core";
import {
  STUDIO_COMPONENT_SCHEMAS, studioOpenApiDocument, validateStudioJsonSchema,
  type StudioRunStatus, type StudioToolCall, type StudioTraceToolCall, type StudioTraceWait
} from "@omega/studio-protocol";
import { studioRunTotals } from "../summary/run-totals.js";
import { studioTraceTree, type StudioTraceWaitInput } from "./trace-tree.js";

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

function event(kind: string, ms: number, nodeId: string | undefined, extra: JsonObject = {}): JsonObject {
  return { kind, timestamp: at(ms), workflowId: "writer-flow", workflowRunId: "wr_1", traceId: "tr_1", ...(nodeId === undefined ? {} : { nodeId }), ...extra };
}
const step = (kind: string, ms: number, nodeId: string, status: string) => event(kind, ms, nodeId, { step: { nodeId, status } });
const tool = (kind: string, ms: number, nodeId: string, call: Partial<StudioToolCall>) => event(kind, ms, nodeId, {
  metadata: { toolCall: { callId: "call-1", toolName: "write_file", source: "model", tag: "destructive", ...call } as unknown as JsonObject }
});

function buildTree(
  status: StudioRunStatus,
  rawEvents: readonly JsonObject[],
  records: readonly AgentWorkflowStepResult[],
  waits: readonly StudioTraceWaitInput[],
  clock = T0 + 2_000
) {
  const events = rawEvents.map((value, index) => ({ seq: index + 1, event: value }));
  const pricedNow = () => false;
  const totals = studioRunTotals({
    runId: "run_1", status, events, waits: waits.map((wait) => ({ since: wait.since, until: wait.until, nodeId: wait.nodeId })), now: clock, pricedNow
  });
  return studioTraceTree({ runId: "run_1", contentLane: "local", events, steps: records, waits, totals, now: clock, pricedNow });
}

describe("StudioTraceWait callId in the trace tree", () => {
  it("copies tool.callId onto the wait node and matches the tool node callId after execution", () => {
    const events: JsonObject[] = [
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 10, "writer", "running"),
      tool("studio.tool.started", 410, "writer", { callId: "call-1", arguments: { path: "notes.md" } }),
      tool("studio.tool.finished", 430, "writer", { callId: "call-1", ok: true, durationMs: 20, result: { written: true } }),
      step("workflow.step.finished", 500, "writer", "succeeded"),
      event("workflow.finished", 501, undefined)
    ];
    const records: AgentWorkflowStepResult[] = [
      { nodeId: "writer", kind: "agent", status: "succeeded", superstep: 1, startedAt: at(10), endedAt: at(500), input: "Write notes", output: { content: "Done." } }
    ];
    const waits: StudioTraceWaitInput[] = [{
      id: "int_tool", kind: "tool", nodeId: "writer", label: "write_file", since: at(100), until: at(400), decision: "approve", withdrawn: false,
      tool: { callId: "call-1", toolName: "write_file", tag: "destructive", arguments: { path: "notes.md" } }
    }];
    const tree = buildTree("succeeded", events, records, waits);
    const wait = tree.nodes.find((node): node is StudioTraceWait => node.kind === "wait" && node.id === "wait:int_tool");
    const toolNode = tree.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.id === "tool:call-1");
    expect(wait).toBeDefined();
    expect(toolNode).toBeDefined();
    expect(wait!.callId).toBe("call-1");
    expect(wait!.callId).toBe(toolNode!.call.callId);
  });

  it("includes callId on an open tool wait with null end time", () => {
    const events: JsonObject[] = [
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 10, "writer", "running")
    ];
    const waits: StudioTraceWaitInput[] = [{
      id: "int_pending", kind: "tool", nodeId: "writer", label: "write_file", since: at(100), until: null, decision: null, withdrawn: false,
      tool: { callId: "call-1", toolName: "write_file", tag: "destructive", arguments: { path: "notes.md" } }
    }];
    const tree = buildTree("waiting", events, [], waits);
    const wait = tree.nodes.find((node): node is StudioTraceWait => node.kind === "wait" && node.id === "wait:int_pending");
    const toolNode = tree.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.id === "tool:call-1");
    expect(wait).toBeDefined();
    expect(toolNode).toBeDefined();
    expect(wait).toMatchObject({ status: "waiting", endedAt: null, waitKind: "tool", callId: "call-1" });
    expect(wait!.callId).toBe(toolNode!.call.callId);
  });

  it("omits the callId key on non-tool waits", () => {
    const events: JsonObject[] = [
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 10, "writer", "running"),
      step("workflow.step.finished", 500, "writer", "succeeded"),
      event("workflow.finished", 501, undefined)
    ];
    const waits: StudioTraceWaitInput[] = [
      { id: "int_approval", kind: "approval", nodeId: "writer", label: "Write the answer", since: at(100), until: at(250), decision: "approve", withdrawn: false },
      { id: "int_pause", kind: "wait", nodeId: "writer", label: "Reply", since: at(260), until: at(400), decision: "answer", withdrawn: false }
    ];
    const tree = buildTree("succeeded", events, [], waits);
    const waitNodes = tree.nodes.filter((node): node is StudioTraceWait => node.kind === "wait");
    expect(waitNodes).toHaveLength(2);
    for (const node of waitNodes) {
      expect("callId" in node).toBe(false);
      expect(node.callId).toBeUndefined();
    }
  });

  it("validates a trace tree with a tool wait callId against the strict OpenAPI schema", () => {
    const events: JsonObject[] = [
      event("workflow.started", 0, undefined),
      step("workflow.step.started", 10, "writer", "running"),
      tool("studio.tool.started", 410, "writer", { callId: "call-1", arguments: { path: "notes.md" } }),
      tool("studio.tool.finished", 430, "writer", { callId: "call-1", ok: true, durationMs: 20, result: { written: true } }),
      step("workflow.step.finished", 500, "writer", "succeeded"),
      event("workflow.finished", 501, undefined)
    ];
    const waits: StudioTraceWaitInput[] = [
      {
        id: "int_tool", kind: "tool", nodeId: "writer", label: "write_file", since: at(100), until: at(400), decision: "approve", withdrawn: false,
        tool: { callId: "call-1", toolName: "write_file", tag: "destructive", arguments: { path: "notes.md" } }
      },
      { id: "int_approval", kind: "approval", nodeId: "writer", label: "Approve", since: at(440), until: at(480), decision: "approve", withdrawn: false }
    ];
    const tree = buildTree("succeeded", events, [], waits);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, document)).toEqual([]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, studioOpenApiDocument())).toEqual([]);
    const waitSchema = STUDIO_COMPONENT_SCHEMAS.StudioTraceWait as { required?: string[]; properties?: Record<string, unknown> };
    expect(waitSchema.required).not.toContain("callId");
    expect(waitSchema.properties?.callId).toBeDefined();
    const waitNode = tree.nodes.find((node): node is StudioTraceWait => node.kind === "wait" && node.id === "wait:int_tool")!;
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceWait" }, { ...waitNode, callId: 123 }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceWait" }, { ...waitNode, unexpected: true }, document)).not.toEqual([]);
  });
});
