// Drift of a run against the graph its entry declares now, on the router fixture's graph shape (no model
// runs: the checkpoints are written out as the runner records them for a run that took the fast lane).
import { describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import type { StudioCheckpoint } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { computeRunDrift } from "./compare.js";
import { entryGraphFingerprints } from "./fingerprints.js";

const router = (fast = "fast", label = "Fast lane"): AgentWorkflow => ({
  id: "router", name: "Router", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" }, { id: "route", kind: "agent", config: { agentId: "route-agent" } },
    { id: fast, kind: "decision", label }, { id: "slow", kind: "decision", label: "Slow lane" }, { id: "final", kind: "output" }
  ],
  edges: [
    { id: "input-route", source: "input", target: "route" },
    { id: `route-${fast}`, source: "route", target: fast, kind: "branch", condition: { path: "output.content", equals: '{"route":"fast"}' } },
    { id: "route-slow", source: "route", target: "slow", kind: "branch", condition: { path: "output.content", equals: '{"route":"slow"}' } },
    { id: `${fast}-final`, source: fast, target: "final" }, { id: "slow-final", source: "slow", target: "final" }
  ]
});
const entry = (workflow: AgentWorkflow, instructions = "Route."): StudioProjectEntry => ({
  id: "router", kind: "workflow", label: "Router", source: { module: "./entries/router.ts", export: "workflow" },
  body: { workflow, agents: [{ id: "route-agent", name: "Route", model: "m", instructions, tools: [] } as never], tools: [] }
});
const checkpoint = (id: string, completed: string[], next: string[]): StudioCheckpoint => ({
  id, phase: "after_superstep", superstep: completed.length - 1, createdAt: "2026-10-13T00:00:00.000Z", completedNodeIds: completed,
  scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: next, state: { nodes: Object.fromEntries(completed.map((node) => [node, null])) }
});
const checkpoints = [
  checkpoint("c0", ["input"], ["route"]), checkpoint("c1", ["input", "route"], ["fast"]), checkpoint("c2", ["input", "route", "fast"], ["final"])
];
const recorded = (current: StudioProjectEntry) => ({
  runId: "run", entryId: "router", generation: 1, recordedAt: "2026-10-13T00:00:00.000Z", fingerprints: entryGraphFingerprints(current.kind, current.body!)
});

describe("run drift", () => {
  it("is current, every checkpoint ok, when nothing changed", () => {
    const now = entry(router());
    const drift = computeRunDrift({ runId: "run", entryId: "router", ranOn: router(), recorded: recorded(now), current: now, checkpoints });
    expect(drift).toMatchObject({ graph: "current", basis: "recorded", changedNodes: [], label: null });
    expect(drift.checkpoints.map((item) => item.forkable)).toEqual(["ok", "ok", "ok"]);
  });

  it("names a node whose label or carried agent changed: an older graph, every checkpoint a warning", () => {
    const relabelled = computeRunDrift({ runId: "run", entryId: "router", ranOn: router(), recorded: recorded(entry(router())),
      current: entry(router("fast", "Express lane")), checkpoints });
    expect(relabelled).toMatchObject({ graph: "older", changedNodes: ["fast"], label: "Ran on an older graph · 1 node changed" });
    expect(relabelled.checkpoints.map((item) => item.reason)).toEqual(Array(3).fill("Code changed since this run · 1 node"));
    const reinstructed = computeRunDrift({ runId: "run", entryId: "router", ranOn: router(), recorded: recorded(entry(router())),
      current: entry(router(), "Route carefully."), checkpoints });
    expect(reinstructed.changedNodes).toEqual(["route"]);
  });

  it("blocks the checkpoints that rely on a renamed node: Can't fork: node `fast` no longer exists", () => {
    const drift = computeRunDrift({ runId: "run", entryId: "router", ranOn: router(), recorded: recorded(entry(router())),
      current: entry(router("fast2")), checkpoints });
    expect(drift).toMatchObject({ graph: "older", removedNodes: ["fast"], addedNodes: ["fast2"], changedNodes: ["route", "final"] });
    expect(drift.checkpoints).toEqual([
      { checkpointId: "c0", forkable: "warn", reason: "Code changed since this run · 4 nodes", nodes: ["route", "final", "fast", "fast2"] },
      { checkpointId: "c1", forkable: "blocked", reason: "Can't fork: node `fast` no longer exists", nodes: ["fast"] },
      { checkpointId: "c2", forkable: "blocked", reason: "Can't fork: node `fast` no longer exists", nodes: ["fast"] }
    ]);
  });

  it("without recorded fingerprints compares the stored graph; with no entry, every checkpoint is blocked", () => {
    const fromGraph = computeRunDrift({
      runId: "run", entryId: "router", ranOn: router(), recorded: undefined, current: entry(router("fast", "X")), checkpoints
    });
    expect(fromGraph).toMatchObject({ basis: "graph", graph: "older", changedNodes: ["fast"] });
    const gone = computeRunDrift({ runId: "run", entryId: "router", ranOn: router(), recorded: undefined, current: undefined, checkpoints });
    expect(gone).toMatchObject({ graph: "unknown", label: null });
    expect(gone.checkpoints[0]).toEqual({
      checkpointId: "c0", forkable: "blocked", reason: "Can't fork: entry `router` is no longer in this project", nodes: []
    });
  });
});
