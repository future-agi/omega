// "Edit output and fork" and "Replay from here" act on the run of a step that the step view shows (UX audit
// run-graph-2). A step that ran more than once is edited at the step its shown run finished in, with that run's output,
// and replayed from the step before that run, never at the newest run's. A run that gave no output (it failed) offers
// no edit rather than another run's output, a step before the node first ran offers neither, and with no step selected
// both act on the newest run, as before.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { nodeRecord, occurrenceStep } from "../node-panel/node-record.js";
import { runFromView, stepCheckpoints } from "../run/run-model.js";
import { NodeForkActions, nodeForkPoints } from "./ForkActions.js";

const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
const step = (nodeId: string, kind: string, status: string, superstep: number, extra: Record<string, unknown> = {}) =>
  ({ nodeId, kind, status, superstep, startedAt: at(superstep), endedAt: at(superstep + 0.5), input: null, ...extra });
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase, superstep, createdAt: at(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const graph = { nodes: [
  { id: "input", kind: "input", label: null }, { id: "draft", kind: "agent", label: "Draft reply" }, { id: "check", kind: "tool", label: "Check reply" }
], edges: [] } as unknown as StudioGraphDocument;
// The draft ran twice, each run with its own output, both successful. The check's first run failed (its fallback sent
// the draft round again) and its second succeeded.
const FIRST = "Your order A-1001 left the depot on Monday and should arrive by Thursday at the latest.";
const SECOND = "Your order arrives Thursday.";
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [
    cp("c0", "after_superstep", 0, ["draft"]), cp("c1", "after_superstep", 1, ["check"]), cp("c2", "after_superstep", 2, ["draft"]),
    cp("c3", "after_superstep", 3, ["check"]), cp("c4", "after_superstep", 4, []), cp("c5", "finished", 4, [])
  ],
  steps: [
    step("input", "input", "succeeded", 0, { input: { message: "Where is my order?" } }),
    step("draft", "agent", "succeeded", 1, { output: FIRST }),
    step("check", "tool", "failed", 2, { error: "The checker timed out" }),
    step("draft", "agent", "succeeded", 3, { output: SECOND }),
    step("check", "tool", "succeeded", 4, { output: { ok: true } })
  ]
} as unknown as StudioRunView;
const run = runFromView(view);
const strip = stepCheckpoints(run);
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const actions = (nodeId: string, checkpoint: StudioCheckpoint | undefined) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <NodeForkActions run={run} graph={graph} readOnly={false} openFork={() => undefined} nodeId={nodeId} checkpoint={checkpoint} />
  </ConnectionProvider>
);

describe("the fork actions of a step that ran more than once", () => {
  it("offer no edit for a run that failed (it gave no output), never another run's output, and replay from before it", () => {
    // c2 is the step that shows the check's first run, the failed one (strip index 2).
    const html = actions("check", strip[2]);
    expect(html).not.toContain('data-testid="node-fork-edit"');
    expect(html).toContain('data-testid="node-fork-replay"');
    // With no step selected the check's newest run, which succeeded, is the one edited.
    expect(actions("check", undefined)).toContain('data-testid="node-fork-edit"');
  });

  it("offer neither at a step before the node first ran", () => {
    expect(actions("check", strip[0])).toBe("");
  });

  it("edit an earlier run at the step it finished in, with that run's output, and replay from the step before it ran", () => {
    const index = occurrenceStep(view, strip, "draft", 1);
    expect(index).toBe(1);
    const points = nodeForkPoints(run, "draft", "agent", strip[index!]);
    expect(points).toEqual({ edit: 1, replay: 0 });
    expect(nodeRecord(view, "draft", strip[points.edit])?.output).toBe(FIRST);
    expect(strip[points.replay]?.nextNodeIds).toContain("draft");
  });

  it("act on the newest run with no step selected, and at a step that shows the newest run", () => {
    expect(nodeForkPoints(run, "draft", "agent", undefined)).toEqual({ edit: 3, replay: 2 });
    expect(nodeRecord(view, "draft", strip[3])?.output).toBe(SECOND);
    expect(nodeForkPoints(run, "draft", "agent", strip[4])).toEqual({ edit: 3, replay: 2 });
  });

  it("resolve a failed run to no edit and its own replay point, and a step before the node ran to neither", () => {
    expect(occurrenceStep(view, strip, "check", 1)).toBe(2);
    expect(nodeForkPoints(run, "check", "tool", strip[2])).toEqual({ edit: -1, replay: 1 });
    expect(nodeForkPoints(run, "check", "tool", undefined)).toEqual({ edit: 4, replay: 3 });
    expect(nodeForkPoints(run, "check", "tool", strip[0])).toEqual({ edit: -1, replay: -1 });
  });
});
