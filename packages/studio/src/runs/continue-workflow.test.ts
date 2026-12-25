import { describe, expect, it } from "vitest";
import { bridgeWorkflow } from "@omega/studio-adapter-bridge";
import { claimStudioContinuation, sameStudioContinuationWorkflow, type StudioContinueContext } from "./continue.js";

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

  it("keeps a run whose LangGraph packages were not tested compatible with every capability of tested ones", () => {
    const current = bridgeWorkflow({ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [],
      checkpointReplay: "idle-root-sdk-v1", subgraphReplay: "declared-subgraph-v1", stateEdit: "native-update-only-v1", stateEditContinue: "idle-root-sdk-v1",
      pendingInterrupts: "head-v1", threadCopy: "idle-full-history-v1", threadFork: "idle-root-checkpoint-v1" });
    expect(sameStudioContinuationWorkflow(recorded, current)).toBe(true);
    expect(sameStudioContinuationWorkflow(current, recorded)).toBe(true);
    for (const key of ["bridgePendingInterrupts", "bridgeSubgraphReplay"]) {
      expect(sameStudioContinuationWorkflow(recorded, { ...current, metadata: { ...current.metadata, [key]: "future-v2" } })).toBe(false);
    }
  });
});

describe("Continue of a LangGraph run Omega has no checkpoint of", () => {
  /** An interrupted run with no checkpoint, as the index holds one whose process was killed. */
  const refusal = async (workflow: typeof recorded, current = workflow, input: object = { input: {}, sessionId: "thread-1" }): Promise<unknown> => {
    const entry = { id: "run-1", status: "interrupted", workflow, input, checkpoints: [], steps: [], lastCheckpointId: undefined };
    const ctx = { fixture: { workflow: current }, runs: {}, events: {}, index: { get: () => Promise.resolve(entry) } } as unknown as StudioContinueContext;
    return claimStudioContinuation(ctx, "run-1", {}, { pid: process.pid, server: "server", attempt: "attempt-1" }).catch((error: unknown) => error);
  };

  it("says that the graph's checkpoints could not be read, not that there was none", async () => {
    const error = await refusal(recorded);
    expect(error).toMatchObject({ status: 409, code: "invalid_run" });
    expect((error as Error).message).toContain("could not read this graph's checkpoints");
    expect((error as Error).message).toContain("Start the run again; every step runs again from the first one.");
    expect((error as Error).message).not.toContain("before its first checkpoint");
  });

  const read = { ...recorded, metadata: { ...recorded.metadata, bridgeCheckpointReplay: "idle-root-sdk-v1" } };
  it("points at the server's start only while the checkpoints still cannot be read", async () => {
    expect((await refusal(recorded) as Error).message).toContain("The server says why when it starts.");
    const error = await refusal(recorded, read);
    expect((error as Error).message).toContain("could not read this graph's checkpoints when it ran");
    expect((error as Error).message).not.toContain("The server says why");
  });

  it("says that a run without a thread kept none", async () => {
    expect(await refusal(read, read, { input: {} })).toMatchObject({ status: 409, code: "invalid_run",
      message: "Run run-1 ran without a thread, so none of its checkpoints were kept and it cannot be continued. Start it again; a run on a thread can be continued after it is cut off." });
  });

  it("keeps the first-checkpoint sentence where checkpoints are read", async () => {
    const error = await refusal(read);
    expect(error).toMatchObject({ status: 409, code: "invalid_run" });
    expect((error as Error).message).toBe("Run run-1 stopped before its first checkpoint, so there is nothing to continue from; start it again.");
  });
});
