// A shareState child keeps only the channels it shares: its seed, its record and its checkpoints hold none of the parent's
// other channels. Deterministic tool steps on the real nested runner; no provider or network.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowChildRun } from "./workflow.js";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
// `draft` is the parent's alone; `mode` both graphs declare, but the step does not share it.
const shared = { notes: { reducer: "append" as const, default: [] }, total: { reducer: "sum" as const, default: 0 } };
const childChannels = { ...shared, mode: { reducer: "last" as const, default: "none" } };
const parentChannels = { ...childChannels, draft: { reducer: "last" as const, default: "" } };
const PARENT_ONLY = "parent-only-draft";
const PARENT_MODE = "parent-mode-value";

const child = (gated: boolean): AgentWorkflow => ({
  id: "child", name: "Child", entryNodeIds: ["in"], outputNodeId: "cout", state: { channels: childChannels },
  nodes: [
    { id: "in", kind: "input" },
    { id: "work", kind: "tool", config: { tool: "child_work" } },
    ...(gated ? [{ id: "gate", kind: "approval" as const, config: { reason: "Approve." } }] : []),
    { id: "cout", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: gated
    ? [{ id: "in-work", source: "in", target: "work" }, { id: "work-gate", source: "work", target: "gate" }, { id: "gate-cout", source: "gate", target: "cout" }]
    : [{ id: "in-work", source: "in", target: "work" }, { id: "work-cout", source: "work", target: "cout" }]
});

const parent = (gated: boolean): AgentWorkflow => ({
  id: "parent", name: "Parent", entryNodeIds: ["start"], outputNodeId: "out", state: { channels: parentChannels },
  nodes: [
    { id: "start", kind: "input" },
    { id: "seed", kind: "tool", config: { tool: "parent_seed" } },
    // The child's input is this step's plain output, so only the shared seed could carry the parent's channels.
    { id: "plain", kind: "tool", config: { tool: "parent_plain" } },
    { id: "sub", kind: "workflow", config: { workflow: child(gated) as unknown as JsonValue, shareState: ["notes", "total"] } },
    { id: "out", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "s-seed", source: "start", target: "seed" }, { id: "seed-plain", source: "seed", target: "plain" }, { id: "plain-sub", source: "plain", target: "sub" }, { id: "sub-out", source: "sub", target: "out" }]
});

type Saved = { readonly workflowId: string; readonly checkpoint: AgentWorkflowCheckpoint };

function runner(saved: Saved[], breakpoints?: { readonly after: string[] }) {
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "parent_seed", description: "Parent values.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["p"], total: 3, mode: PARENT_MODE, draft: PARENT_ONLY } } }) }));
  tools.register(defineTool({ name: "parent_plain", description: "Plain output.", inputSchema: { type: "object" }, execute: () => "go" }));
  tools.register(defineTool({ name: "child_work", description: "Child values.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["c"], total: 2 } } }) }));
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), ...(breakpoints === undefined ? {} : { breakpoints }), onCheckpoint: (checkpoint, context) => { saved.push({ workflowId: context.workflowId, checkpoint: clone(checkpoint) }); } });
}

/**
 * Every child run record under `value`, at any depth: step `childRuns`, including the copies a checkpoint keeps under
 * `inFlightChildRuns.<nodeId>.childRuns` while a step runs.
 */
function childRecords(value: unknown, found: JsonObject[] = []): JsonObject[] {
  if (Array.isArray(value)) {
    for (const item of value) childRecords(item, found);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "childRuns" && Array.isArray(item)) found.push(...item.filter((run): run is JsonObject => typeof run === "object" && run !== null && !Array.isArray(run)));
      childRecords(item, found);
    }
  }
  return found;
}

function expectOnlySharedChannels(records: readonly JsonObject[]): void {
  expect(records.length).toBeGreaterThan(0);
  expect(records.some((record) => (record as unknown as AgentWorkflowChildRun).sharedSeed !== undefined), "a record keeps the seed").toBe(true);
  for (const record of records) {
    const seed = (record as unknown as AgentWorkflowChildRun).sharedSeed;
    if (seed !== undefined) expect(Object.keys(seed).sort()).toEqual(["notes", "total"]);
    const text = JSON.stringify(record);
    expect(text).not.toContain(PARENT_ONLY);
    expect(text).not.toContain(PARENT_MODE);
  }
}

describe("a shareState child's seed", () => {
  it("holds only the shared channels; the child's record and checkpoints hold none of the parent's others", async () => {
    const saved: Saved[] = [];
    const run = clone(await runner(saved).run(parent(false), { input: "x" }));
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ notes: ["p", "c"], total: 5, mode: PARENT_MODE, draft: PARENT_ONLY });
    const record = run.steps.find((step) => step.nodeId === "sub")!.childRuns![0]!;
    expect(record.sharedSeed).toEqual({ notes: ["p"], total: 3 });
    expectOnlySharedChannels(childRecords(run.steps));
    expectOnlySharedChannels(childRecords(run.checkpoints));
    expectOnlySharedChannels(childRecords(saved));
    // The child's own saved checkpoints (persisted under its run id) hold its channels only.
    const childSaved = saved.filter((item) => item.workflowId === "child");
    expect(childSaved.length).toBeGreaterThan(0);
    for (const item of childSaved) {
      expect(JSON.stringify(item.checkpoint)).not.toContain(PARENT_ONLY);
      expect(JSON.stringify(item.checkpoint)).not.toContain(PARENT_MODE);
    }
  });

  it("holds only the shared channels while the child waits, and the resumed child still writes back its change once", async () => {
    const saved: Saved[] = [];
    const r = runner(saved);
    const workflow = parent(true);
    const waiting = clone(await r.run(workflow, { input: "x" }));
    expect(waiting.status).toBe("waiting");
    expectOnlySharedChannels(childRecords(waiting.steps));
    expectOnlySharedChannels(childRecords(waiting.checkpoints));
    expectOnlySharedChannels(childRecords(saved));
    const resumed = clone(await r.resume(workflow, { input: "x", metadata: { workflowApprovals: { "sub/gate": true } } }, { checkpoint: waiting.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ notes: ["p", "c"], total: 5, mode: PARENT_MODE, draft: PARENT_ONLY });
    expectOnlySharedChannels(childRecords(resumed.steps));
  });

  it("drops the parent's other channels from a waiting child record that still holds them, and resumes against the shared values", async () => {
    const r = runner([]);
    const workflow = parent(true);
    const waiting = clone(await r.run(workflow, { input: "x" }));
    expect(waiting.status).toBe("waiting");
    // A record kept with the parent's whole state as its seed.
    const checkpoint = clone(waiting.checkpoints.at(-1)!);
    const widen = (records: readonly JsonObject[]): number => {
      let count = 0;
      for (const record of records) {
        if ((record as unknown as AgentWorkflowChildRun).sharedSeed !== undefined) {
          (record as Record<string, JsonValue>).sharedSeed = { notes: ["p"], total: 3, mode: PARENT_MODE, draft: PARENT_ONLY };
          count += 1;
        }
      }
      return count;
    };
    expect(widen(childRecords(checkpoint)), "the waiting record the resume reads").toBeGreaterThan(0);
    const resumed = clone(await r.resume(workflow, { input: "x", metadata: { workflowApprovals: { "sub/gate": true } } }, { checkpoint }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ notes: ["p", "c"], total: 5, mode: PARENT_MODE, draft: PARENT_ONLY });
    // The resumed step's record (the last `sub` step; the earlier one is the restored wait).
    const record = resumed.steps.filter((step) => step.nodeId === "sub").at(-1)!.childRuns![0]!;
    expect(record.status).toBe("succeeded");
    expect(record.sharedSeed).toEqual({ notes: ["p"], total: 3 });
  });

  // A record kept before the seed held the shared channels only: its seed holds the parent's whole state.
  const widenedWait = async (r: ReturnType<typeof runner>, workflow: AgentWorkflow): Promise<AgentWorkflowCheckpoint> => {
    const waiting = clone(await r.run(workflow, { input: "x" }));
    expect(waiting.status).toBe("waiting");
    const checkpoint = clone(waiting.checkpoints.at(-1)!);
    let count = 0;
    for (const record of childRecords(checkpoint)) {
      if ((record as unknown as AgentWorkflowChildRun).sharedSeed !== undefined) {
        (record as Record<string, JsonValue>).sharedSeed = { notes: ["p"], total: 3, mode: PARENT_MODE, draft: PARENT_ONLY };
        count += 1;
      }
    }
    expect(count, "the waiting record the resume reads").toBeGreaterThan(0);
    return checkpoint;
  };

  it("stores the shared channels only once a record that held the parent's other channels resumes to the end", async () => {
    const saved: Saved[] = [];
    const r = runner(saved);
    const workflow = parent(true);
    const checkpoint = await widenedWait(r, workflow);
    saved.length = 0;
    const resumed = clone(await r.resume(workflow, { input: "x", metadata: { workflowApprovals: { "sub/gate": true } } }, { checkpoint }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ notes: ["p", "c"], total: 5, mode: PARENT_MODE, draft: PARENT_ONLY });
    expectOnlySharedChannels(childRecords(resumed.steps));
    // The checkpoints this resume saved (the run's list starts with the one it resumed from, kept as it was given).
    expectOnlySharedChannels(childRecords(resumed.checkpoints.filter((item) => item.id !== checkpoint.id)));
    expectOnlySharedChannels(childRecords(saved));
  });

  it("stores the shared channels only when a record that held the parent's other channels is saved again while it still waits", async () => {
    const saved: Saved[] = [];
    const r = runner(saved);
    const workflow = parent(true);
    const checkpoint = await widenedWait(r, workflow);
    saved.length = 0;
    const again = clone(await r.resume(workflow, { input: "x" }, { checkpoint }));
    expect(again.status).toBe("waiting");
    expectOnlySharedChannels(childRecords(again.steps));
    expectOnlySharedChannels(childRecords(again.checkpoints.filter((item) => item.id !== checkpoint.id)));
    expectOnlySharedChannels(childRecords(saved));
    // And a resume from the re-saved checkpoint still writes back the child's change once.
    const resumed = clone(await r.resume(workflow, { input: "x", metadata: { workflowApprovals: { "sub/gate": true } } }, { checkpoint: again.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ notes: ["p", "c"], total: 5, mode: PARENT_MODE, draft: PARENT_ONLY });
    expectOnlySharedChannels(childRecords(resumed.steps));
  });

  it("stores the shared channels only in the seeds a nested record keeps in its child's checkpoints once it resumes", async () => {
    // The shareState step runs one level down: the seeds sit in the outer record's copies of the middle run's checkpoints.
    const outer: AgentWorkflow = {
      id: "outer", name: "Outer", entryNodeIds: ["oin"], outputNodeId: "oout",
      nodes: [
        { id: "oin", kind: "input" },
        { id: "mid", kind: "workflow", config: { workflow: parent(true) as unknown as JsonValue } },
        { id: "oout", kind: "output" }
      ],
      edges: [{ id: "oin-mid", source: "oin", target: "mid" }, { id: "mid-oout", source: "mid", target: "oout" }]
    };
    const saved: Saved[] = [];
    const r = runner(saved);
    const waiting = clone(await r.run(outer, { input: "x" }));
    expect(waiting.status).toBe("waiting");
    const checkpoint = clone(waiting.checkpoints.at(-1)!);
    let count = 0;
    for (const record of childRecords(checkpoint)) {
      if ((record as unknown as AgentWorkflowChildRun).sharedSeed !== undefined) {
        (record as Record<string, JsonValue>).sharedSeed = { notes: ["p"], total: 3, mode: PARENT_MODE, draft: PARENT_ONLY };
        count += 1;
      }
    }
    expect(count, "the nested records the resume reads").toBeGreaterThan(0);
    saved.length = 0;
    const seedsOf = (records: readonly JsonObject[]) => records.flatMap((record) => {
      const seed = (record as unknown as AgentWorkflowChildRun).sharedSeed;
      return seed === undefined ? [] : [Object.keys(seed).sort()];
    });
    const resumed = clone(await r.resume(outer, { input: "x", metadata: { workflowApprovals: { "mid/sub/gate": true } } }, { checkpoint }));
    expect(resumed.status).toBe("succeeded");
    for (const records of [childRecords(resumed.steps), childRecords(resumed.checkpoints.filter((item) => item.id !== checkpoint.id)), childRecords(saved)]) {
      const seeds = seedsOf(records);
      expect(seeds.length).toBeGreaterThan(0);
      for (const seed of seeds) expect(seed).toEqual(["notes", "total"]);
    }
  });

  it("stores the shared channels only in a settled sibling's record when a run resumes a child stopped at a breakpoint", async () => {
    // Two shareState steps in one superstep: `b` stops at a breakpoint inside its child while `a` has settled.
    const twin: AgentWorkflow = {
      ...parent(false), id: "twin",
      nodes: [
        ...parent(false).nodes.filter((node) => node.id !== "sub"),
        { id: "a", kind: "workflow", config: { workflow: child(false) as unknown as JsonValue, shareState: ["notes", "total"] } },
        { id: "b", kind: "workflow", config: { workflow: child(false) as unknown as JsonValue, shareState: ["notes", "total"] } }
      ],
      edges: [
        { id: "s-seed", source: "start", target: "seed" }, { id: "seed-plain", source: "seed", target: "plain" },
        { id: "plain-a", source: "plain", target: "a" }, { id: "plain-b", source: "plain", target: "b" },
        { id: "a-out", source: "a", target: "out" }, { id: "b-out", source: "b", target: "out" }
      ]
    };
    for (const withSteps of [false, true]) {
      const saved: Saved[] = [];
      const r = runner(saved, { after: ["b:work"] });
      const paused = clone(await r.run(twin, { input: "x" }));
      expect(paused.status).toBe("waiting");
      const checkpoint = clone(paused.checkpoints.at(-1)!);
      expect(checkpoint.state.deferredChildBarrier).toBe(true);
      const steps = clone(paused.steps);
      let count = 0;
      for (const record of [...childRecords(checkpoint), ...childRecords(steps)]) {
        if ((record as unknown as AgentWorkflowChildRun).sharedSeed !== undefined) {
          (record as Record<string, JsonValue>).sharedSeed = { notes: ["p"], total: 3, mode: PARENT_MODE, draft: PARENT_ONLY };
          count += 1;
        }
      }
      expect(count, "the records the resume reads").toBeGreaterThan(1);
      saved.length = 0;
      const resumed = clone(await r.resume(twin, { input: "x" }, { checkpoint, ...(withSteps ? { previousSteps: steps } : {}) }));
      expect(resumed.status, `previousSteps: ${withSteps}`).toBe("succeeded");
      expectOnlySharedChannels(childRecords(resumed.steps));
      expectOnlySharedChannels(childRecords(resumed.checkpoints.filter((item) => item.id !== checkpoint.id)));
      expectOnlySharedChannels(childRecords(saved));
    }
  });
});
