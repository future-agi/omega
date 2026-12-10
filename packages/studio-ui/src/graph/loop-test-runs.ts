// Test data for the map's loop tests (imported by *.test.ts only, so the page never bundles it): the Draft and review
// sample's graph document as `GET /studio/v1/entries/draft-review/graph` returns it, and runs of it shaped as core's
// bounded loops record them (studio/loops): each step inside the loop carries `loopPasses`, and a pass that goes round
// clears the loop body's finished marks and matched edges from the next checkpoint, then matches the loop edge, with
// the loop's counter in `state.loops`.
//
//   brief → write → review → verdict ──needs work, max 3──▶ write   (the loop: until verdict = "approved")
//                              verdict ──once the loop ends──▶ approved? ──approved──▶ publish ──▶ final
//                                                                       └─still needs work─▶ editor ──▶ final

import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { runFromView, type RunModel } from "../run/run-model.js";
import { gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";

export const LOOP_EDGE = "verdict-write";
export const UNTIL = { path: "output.content.verdict", equals: "approved" } as const;

export const DRAFT_REVIEW = graphDoc([
  gnode("brief", "input", { label: "Brief" }),
  gnode("write", "agent", { label: "Write the draft", config: { agentId: "writer", model: "vertex:gemini-3.5-flash", tools: [] } }),
  gnode("review", "agent", { label: "Review the draft", config: { agentId: "critic", model: "vertex:gemini-3.5-flash", tools: [] } }),
  gnode("verdict", "tool", { label: "Read the verdict", config: { tool: "read_verdict" } }),
  gnode("approved", "decision", { label: "Approved?" }),
  gnode("publish", "tool", { label: "Publish", config: { tool: "publish_post" } }),
  gnode("editor", "tool", { label: "Hand to an editor", config: { tool: "hand_to_editor" } }),
  gnode("final", "output", { label: "Result" })
], [
  gedge("brief", "write"), gedge("write", "review"), gedge("review", "verdict"),
  gedge("verdict", "write", { label: "needs work", loop: { until: UNTIL, maxPasses: 3 } }),
  gedge("verdict", "approved", { kind: "fallback", label: "once the loop ends" }),
  gedge("approved", "publish", { kind: "branch", label: "approved", condition: UNTIL }),
  gedge("approved", "editor", { kind: "fallback", label: "still needs work" }),
  gedge("publish", "final"), gedge("editor", "final")
]);

const pass = (n: number) => ({ loopPasses: [{ edgeId: LOOP_EDGE, pass: n, maxPasses: 3 }] });
const verdict = (said: string) => ({ toolResult: { id: "c", name: "read_verdict", ok: true, content: { verdict: said, notes: "" } } });
const loops = (passNo: number, status: string): StudioCheckpoint["state"] => ({ loops: { [LOOP_EDGE]: { pass: passNo, maxPasses: 3, status } } });
const cp = (superstep: number, completed: string[], matched: string[], next: string[], state: StudioCheckpoint["state"] = {}, phase: StudioCheckpoint["phase"] = "after_superstep"): StudioCheckpoint => ({
  id: `cp${superstep}${phase}`, phase, superstep, createdAt: `2026-10-22T10:00:${String(superstep + 1).padStart(2, "0")}.000Z`,
  completedNodeIds: completed, scheduledNodeIds: next, matchedEdgeIds: matched, nextNodeIds: next, state
});

/** Pass 1 needs work, pass 2 is approved: write, review and verdict ran twice each, then approved, publish and final. */
export function approvedAtPass2(): RunModel {
  const body = ["write", "review", "verdict"];
  return runFromView(runView("succeeded", [
    step("brief", "input", 0, { topic: "Weekend opening hours" }),
    step("write", "agent", 1, { content: "Draft v1: We now open on weekends." }, pass(1)),
    step("review", "agent", 2, { content: "{\"verdict\":\"needs work\",\"notes\":\"Say the hours.\"}" }, pass(1)),
    step("verdict", "tool", 3, { content: { verdict: "needs work" } }, { ...pass(1), ...verdict("needs work") }),
    step("write", "agent", 4, { content: "Draft v2: Open Saturdays and Sundays, 10 to 4." }, pass(2)),
    step("review", "agent", 5, { content: "{\"verdict\":\"approved\",\"notes\":\"\"}" }, pass(2)),
    step("verdict", "tool", 6, { content: { verdict: "approved" } }, { ...pass(2), ...verdict("approved") }),
    step("approved", "decision", 7, { content: { verdict: "approved" } }),
    step("publish", "tool", 8, { content: { published: true } }, { toolResult: { id: "p", name: "publish_post", ok: true, content: { published: true } } }),
    step("final", "output", 9, { published: true })
  ], [
    cp(0, ["brief"], ["brief-write"], ["write"], loops(1, "pending")),
    cp(1, ["brief", "write"], ["brief-write", "write-review"], ["review"], loops(1, "running")),
    cp(2, ["brief", "write", "review"], ["brief-write", "write-review", "review-verdict"], ["verdict"], loops(1, "running")),
    // The loop goes round: the body's marks and edges are cleared, the loop edge is matched.
    cp(3, ["brief"], ["brief-write", LOOP_EDGE], ["write"], loops(2, "running")),
    cp(4, ["brief", "write"], ["brief-write", LOOP_EDGE, "write-review"], ["review"], loops(2, "running")),
    cp(5, ["brief", ...body.slice(0, 2)], ["brief-write", LOOP_EDGE, "write-review", "review-verdict"], ["verdict"], loops(2, "running")),
    cp(6, ["brief", ...body], ["brief-write", LOOP_EDGE, "write-review", "review-verdict", "verdict-approved"], ["approved"], loops(2, "exited")),
    cp(7, ["brief", ...body, "approved"], ["brief-write", LOOP_EDGE, "write-review", "review-verdict", "verdict-approved", "approved-publish"], ["publish"], loops(2, "exited")),
    cp(8, ["brief", ...body, "approved", "publish"], ["brief-write", LOOP_EDGE, "write-review", "review-verdict", "verdict-approved", "approved-publish", "publish-final"], ["final"], loops(2, "exited")),
    cp(9, ["brief", ...body, "approved", "publish", "final"], ["brief-write", LOOP_EDGE, "write-review", "review-verdict", "verdict-approved", "approved-publish", "publish-final"], [], loops(2, "exited")),
    cp(9, ["brief", ...body, "approved", "publish", "final"], ["brief-write", LOOP_EDGE, "write-review", "review-verdict", "verdict-approved", "approved-publish", "publish-final"], [], loops(2, "exited"), "finished")
  ]));
}

/** The same run while the writer runs its second pass (superstep 4): the loop went round once. */
export function writingPass2(): RunModel {
  const done = approvedAtPass2();
  const view = done.view!;
  const steps = view.steps.filter((record) => record.superstep <= 3);
  const checkpoints = view.checkpoints.filter((checkpoint) => checkpoint.superstep <= 3 && checkpoint.phase !== "finished");
  const model = runFromView(runView("running", steps, checkpoints) as StudioRunView);
  return { ...model, status: "running", nodes: { ...model.nodes, brief: "done", write: "running", review: "done", verdict: "done" } };
}

/** The server's run totals for `approvedAtPass2` (lane L3's shape): each run of a step is its own row. */
export const LOOP_TOTALS = {
  steps: [
    { nodeId: "brief", occurrence: 1, agentMs: 0, humanWaitMs: 0 },
    { nodeId: "write", occurrence: 1, agentMs: 1200, humanWaitMs: 0 }, { nodeId: "write", occurrence: 2, agentMs: 900, humanWaitMs: 0 },
    { nodeId: "review", occurrence: 1, agentMs: 700, humanWaitMs: 0 }, { nodeId: "review", occurrence: 2, agentMs: 600, humanWaitMs: 0 },
    { nodeId: "verdict", occurrence: 1, agentMs: 2, humanWaitMs: 0 }, { nodeId: "verdict", occurrence: 2, agentMs: 1, humanWaitMs: 0 },
    { nodeId: "approved", occurrence: 1, agentMs: 0, humanWaitMs: 0 }, { nodeId: "publish", occurrence: 1, agentMs: 3, humanWaitMs: 0 },
    { nodeId: "final", occurrence: 1, agentMs: 0, humanWaitMs: 0 }
  ]
};
