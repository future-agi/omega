import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner, agentWorkflowStreamEventToJson, claimWaitingWorkflowRun, InMemoryWorkflowRunStore,
  type AgentWorkflow, type AgentWorkflowStreamEvent, type JsonObject
} from "@omega/core";
import { parseStudioEvent, runFromRecord, studioEventFromCore, StudioProtocolError, protocolErrorBody } from "./index.js";

// Deterministic: approval -> output nodes only, no model. The user's own input carries a key that
// happens to share the name of core's internal claim marker; it is user data, not a claim.
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", nodes: [
    { id: "review", kind: "approval", config: { approvalId: "release" } },
    { id: "out", kind: "output", config: { inputFrom: "input" } }
  ], edges: [{ id: "go", source: "review", target: "out" }], outputNodeId: "out"
};
const userInput = { workflowRunClaim: "user-value", keep: 1 };

async function claimedEcho() {
  const raw: AgentWorkflowStreamEvent[] = [];
  const events: JsonObject[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent) => { raw.push(event); events.push(agentWorkflowStreamEventToJson(event)); };
  const run = await new AgentWorkflowRunner({ onEvent }).run(echo, { input: userInput });
  const store = new InMemoryWorkflowRunStore();
  await store.save({ workflow: echo, input: { input: userInput }, run, streamEvents: events, metadata: { visible: "keep" } });
  const claimed = await claimWaitingWorkflowRun(store, run.id);
  return { store, run, raw, events, claimed };
}

describe("public Studio projections (deterministic, no model)", () => {
  it("removes core's claim marker from record-level metadata only, without mutating storage", async () => {
    const { store, run, claimed } = await claimedEcho();
    expect(claimed.record.metadata?.workflowRunClaim).toBeDefined();
    const before = JSON.stringify(claimed.record);
    const visible = runFromRecord(claimed.record);
    expect(visible.metadata).toEqual({ visible: "keep" });
    expect(JSON.stringify(claimed.record)).toBe(before);
    expect((await store.get(run.id))?.metadata?.workflowRunClaim).toEqual(claimed.record.metadata?.workflowRunClaim);
  });

  it("returns a user's workflowRunClaim key in output, steps, checkpoints and approvals verbatim", async () => {
    const { claimed } = await claimedEcho();
    // Sanity: the real runner placed the user value in every one of these positions.
    for (const part of [claimed.record.run.output, claimed.record.run.steps, claimed.record.run.checkpoints]) {
      expect(JSON.stringify(part)).toContain("user-value");
    }
    const visible = runFromRecord(claimed.record);
    expect(visible.output).toEqual(claimed.record.run.output);
    expect(visible.steps).toEqual(claimed.record.run.steps);
    expect(visible.checkpoints).toEqual(claimed.record.run.checkpoints);
    expect(visible.approvals?.map((approval) => approval.input)).toEqual([userInput]);
  });

  it("returns core and stored event payloads verbatim, including a user's workflowRunClaim key", async () => {
    const { raw, events } = await claimedEcho();
    expect(JSON.stringify(events)).toContain("user-value");
    const before = JSON.stringify(events);
    expect(raw.map(studioEventFromCore)).toEqual(JSON.parse(JSON.stringify(events)));
    expect(events.map(parseStudioEvent)).toEqual(events);
    const nested = { kind: "workflow.started", timestamp: "2026-10-12T00:00:00Z", workflowRunId: "run", workflowId: "flow", traceId: "trace",
      metadata: { context: { workflowRunClaim: "mine" } }, output: { nested: [{ workflowRunClaim: "user", visible: true }] } };
    expect(parseStudioEvent(nested)).toEqual(nested);
    expect(studioEventFromCore(nested as AgentWorkflowStreamEvent)).toEqual(nested);
    expect(JSON.stringify(events)).toBe(before);
  });

  it("serializes retryable storage errors distinctly from request conflicts", () => {
    const error = new StudioProtocolError("storage_unavailable", "Could not claim run", 503, { retryable: true, operation: "claim", outcome: "unknown" });
    expect(error.status).toBe(503);
    expect(JSON.parse(JSON.stringify(protocolErrorBody(error)))).toEqual({ error: {
      code: "storage_unavailable", message: "Could not claim run", details: { retryable: true, operation: "claim", outcome: "unknown" }
    } });
  });
});
