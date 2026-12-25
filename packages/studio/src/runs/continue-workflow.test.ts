import { describe, expect, it } from "vitest";
import { bridgeWorkflow } from "@omega/studio-adapter-bridge";
import { sameStudioContinuationWorkflow } from "./continue.js";

const recorded = bridgeWorkflow({ id: "graph", label: "Graph", framework: "langgraph", state: "native",
  streams: ["update"], interrupts: true, requiredEnv: [] });

describe("bridge continuation capability-only upgrades", () => {
  it("GREEN-R24R2-REPLAY-IDENTITY keeps pre-replay waiting/interrupted envelopes compatible", () => {
    const current = { ...recorded, metadata: { ...recorded.metadata, bridgeCheckpointReplay: "idle-root-sdk-v1" } };
    expect(sameStudioContinuationWorkflow(recorded, current)).toBe(true);
    expect(sameStudioContinuationWorkflow(current, recorded)).toBe(true);
  });

  it("R24R2-STATE-EDIT-IDENTITY keeps pre-state-edit waiting/interrupted envelopes compatible", () => {
    const current = { ...recorded, metadata: { ...recorded.metadata, bridgeCheckpointReplay: "idle-root-sdk-v1",
      bridgeStateEdit: "native-update-only-v1" } };
    expect(sameStudioContinuationWorkflow(recorded, current)).toBe(true);
    expect(sameStudioContinuationWorkflow(current, recorded)).toBe(true);
    expect(sameStudioContinuationWorkflow(current, { ...current, nodes: [...current.nodes, { id: "changed", kind: "agent" }] })).toBe(false);
    expect(sameStudioContinuationWorkflow(recorded, { ...current, metadata: { ...current.metadata, bridgeStateEdit: "future-v2" } })).toBe(false);
  });

  it("knows a workflow again whose text Postgres could not hold", () => {
    const project: AgentWorkflow = { id: "w", name: "a \u0000 b \ud83d", nodes: [], edges: [] };
    expect(sameStudioContinuationWorkflow({ ...project, name: "a \ufffd b \ufffd" }, project)).toBe(true);
    expect(sameStudioContinuationWorkflow({ ...project, name: "a \ufffd c \ufffd" }, project)).toBe(false);
    expect(sameStudioContinuationWorkflow({ ...project, name: "\\u0000" }, { ...project, name: "\ufffd" })).toBe(false);
  });
});
