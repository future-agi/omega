import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { checkpointFromCore, parseStudioCheckpoint } from "./checkpoint.js";
import { runFromRecord } from "./run.js";
import { STUDIO_COMPONENT_SCHEMAS as schemas } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

const initial = {
  id: "initial", phase: "after_superstep" as const, superstep: -1, createdAt: "2026-11-17T00:00:00Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["input"],
  state: { input: "hello", nodes: {}, steps: [] }
};
const root = { components: { schemas } };
const validate = (name: string, value: unknown) => validateStudioJsonSchema(schemas[name]!, value, root);

describe("initial workflow checkpoint protocol", () => {
  it("round-trips the initial sentinel through core projection and JSON", () => {
    expect(parseStudioCheckpoint(JSON.parse(JSON.stringify(checkpointFromCore(initial))))).toEqual(initial);
  });

  it("admits the initial checkpoint in checkpoint, history and run-state schemas", () => {
    expect.soft(validate("StudioCheckpoint", initial)).toEqual([]);
    expect.soft(validate("StudioHistoryPage", { order: "newest_first", before: null,
      items: [{ runId: "run", threadId: null, checkpoint: initial }] })).toEqual([]);
    expect(validate("StudioRunState", { runId: "run", threadId: null, status: "paused", checkpointId: initial.id,
      phase: initial.phase, superstep: -1, values: initial.state, next: initial.nextNodeIds, completed: [], output: null })).toEqual([]);
  });

  it.each([
    { superstep: -2 }, { superstep: -0.5 }, { phase: "waiting" }, { phase: "failed" }, { phase: "finished" },
    { completedNodeIds: ["input"] }, { scheduledNodeIds: ["input"] }, { matchedEdgeIds: ["edge"] }, { nextNodeIds: [] }
  ])("rejects non-initial negative checkpoints: %j", (patch) => {
    const invalid = { ...initial, ...patch };
    expect(() => parseStudioCheckpoint(invalid)).toThrow();
    expect(validate("StudioCheckpoint", invalid)).not.toEqual([]);
  });

  it.each(["after_superstep", "waiting", "failed", "finished"])("keeps ordinary %s checkpoints valid", (phase) => {
    const checkpoint = { ...initial, phase, superstep: 0, completedNodeIds: ["input"], nextNodeIds: [] };
    expect(parseStudioCheckpoint(checkpoint)).toEqual(checkpoint);
    expect(validate("StudioCheckpoint", checkpoint)).toEqual([]);
  });

  it("projects a paused run and resumed history without rejecting the initial checkpoint", async () => {
    const workflow: AgentWorkflow = { id: "entry", name: "Entry", nodes: [{ id: "input", kind: "input" }], edges: [] };
    const input = { input: "hello" };
    const runner = new AgentWorkflowRunner({ breakpoints: { before: ["input"] } });
    const store = new InMemoryWorkflowRunStore();
    const paused = await runner.run(workflow, input);
    const checkpoint = paused.checkpoints[0]!;
    expect(checkpoint.superstep).toBe(-1);
    const pausedView = runFromRecord(await store.save({ workflow, input, run: paused }));
    expect(pausedView.status).toBe("paused");
    const resumed = await runner.resume(workflow, input, { checkpoint: JSON.parse(JSON.stringify(checkpoint)),
      previousSteps: paused.steps, previousCheckpoints: paused.checkpoints });
    const view = runFromRecord(await store.save({ workflow, input, run: resumed }));
    expect(view.status).toBe("succeeded");
    expect(view.checkpoints[0]).toEqual(checkpoint);
    for (const run of [pausedView, view]) {
      const serialized = JSON.parse(JSON.stringify({ ...run, threadId: null, entryId: null }));
      expect(validate("StudioRunView", serialized)).toEqual([]);
      expect(serialized.checkpoints.map(parseStudioCheckpoint)).toEqual(run.checkpoints);
    }
  });

  it("keeps a core run's graphFingerprint through runFromRecord, the schema and JSON, and rejects a malformed one", async () => {
    const workflow: AgentWorkflow = { id: "stamped", name: "Stamped", nodes: [{ id: "input", kind: "input" }], edges: [] };
    const input = { input: "hello" };
    const run = await new AgentWorkflowRunner({ breakpoints: { before: ["input"] } }).run(workflow, input);
    const stamped = run.checkpoints.at(-1)! as typeof run.checkpoints[number] & { readonly graphFingerprint?: string };
    expect(stamped.graphFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const view = runFromRecord(await new InMemoryWorkflowRunStore().save({ workflow, input, run }));
    expect(view.checkpoints.length).toBe(run.checkpoints.length);
    for (const checkpoint of view.checkpoints) expect(checkpoint.graphFingerprint).toBe(stamped.graphFingerprint);
    const projected = checkpointFromCore(stamped);
    expect(parseStudioCheckpoint(JSON.parse(JSON.stringify(projected)))).toEqual(projected);
    expect(validate("StudioCheckpoint", JSON.parse(JSON.stringify(projected)))).toEqual([]);
    for (const graphFingerprint of ["ABC", "A".repeat(64), "g".repeat(64), 7, null]) {
      const invalid = { ...initial, graphFingerprint };
      expect(() => parseStudioCheckpoint(invalid)).toThrow("checkpoint graphFingerprint must be 64 lowercase hex characters");
      expect(validate("StudioCheckpoint", invalid)).not.toEqual([]);
    }
  });
});
