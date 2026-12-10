import { describe, expect, it } from "vitest";
import type { WorkflowAgentStepHookContext } from "@omega/core";
import { parseStudioModelGatewayEvent, type StudioModelGatewayEvent } from "@omega/studio-protocol/client";
import { studioCallStepHooks } from "./step-hooks.js";

// The stream event a failed model stream that carries a thrown refusal-like error becomes. Studio's failure card reads
// this event: packages/studio-ui/src/failure/failure-gateway-evidence.test.tsx folds the same literal into the real
// error panel, so a change to this event changes that literal too.
const REFUSAL_EVENT: StudioModelGatewayEvent = {
  kind: "studio.model.gateway", timestamp: "1970-01-01T00:00:00.000Z", workflowId: "workflow", workflowRunId: "execution",
  traceId: "trace", nodeId: "draft", nodeKind: "agent", metadata: { gatewayRequest: {
    requestKey: JSON.stringify(["gateway", "01ARZ3NDEKTSV4RRFFQ69G5FAV"]), callId: "model_runtime_0", executionId: "execution",
    runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final",
    evidence: { dispatched: false, gatewayRequestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "client-demo-refusal" }
  } }
};

describe("a thrown refusal-like error in a failed model stream", () => {
  it("reaches the stream as one gateway event that the failure card's parser accepts", async () => {
    const emitted: unknown[] = [];
    const hooks = studioCallStepHooks({ toolOf: () => undefined, now: () => 0, emit: async (event) => {
      // What is streamed is JSON: the card reads the serialized event, never the error text or object.
      emitted.push(JSON.parse(JSON.stringify(event)));
    } }).agentRunOptions!({ workflowRunId: "execution", workflow: { id: "workflow" }, traceId: "trace",
      node: { id: "draft", kind: "agent" }, runInput: { input: "demo" } } as unknown as WorkflowAgentStepHookContext);
    try {
      throw Object.assign(new Error("refused"), { name: "OneKeyGatewayRefusalError", gatewayEvidence: Object.freeze({ dispatched: false,
        requestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "client-demo-refusal" }) });
    } catch (error) {
      // Core delivers the caught error through its existing failed-stream carrier; no invented error hook.
      await (await hooks)!.onModelStreamEvent!({ kind: "model.stream.failed", error: { cause: error } } as never,
        { runId: "runtime", turn: 0, model: "demo", agent: { instructions: "" } } as never);
    }
    expect(emitted).toEqual([REFUSAL_EVENT]);
    expect(parseStudioModelGatewayEvent(emitted[0])).toEqual(REFUSAL_EVENT);
  });
});
