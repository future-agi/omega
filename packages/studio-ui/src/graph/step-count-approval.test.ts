// A workflow run that waited for an approval and was approved: core records the wait (a waiting checkpoint) and the
// approved run of the same step (the next superstep) as two checkpoints. The step view's "step N of M" and the map's
// note count steps as the map shows them, so the wait and the run it resumed are one step: a 4-node map says "of 4",
// never "of 5" (grade C, S2-workflow-run-why-1440: "step 2 of 5" beside a 4-node map).
import { describe, expect, it } from "vitest";
import { nodeStepPlace } from "./map-moment.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { runFromView } from "../run/run-model.js";
import { stepWhere } from "../inspector/step-words.js";

const GREETER = graphDoc(
  [gnode("input", "input"), gnode("agent", "agent"), gnode("approval", "approval"), gnode("final", "output")],
  [gedge("input", "agent"), gedge("agent", "approval"), gedge("approval", "final")]
);

// As core records it (input, agent, approval waiting at 2, approved at 3, final at 4, then finished).
const approved = () => runFromView(runView("succeeded", [
  step("input", "input", 0, "hello"),
  step("agent", "agent", 1, { content: "Hi" }),
  { ...step("approval", "approval", 2, null), status: "waiting" },
  step("approval", "approval", 3, { approved: true }),
  step("final", "output", 4, "Hi")
], [
  checkpoint(0, ["input"], ["input-agent"], ["agent"]),
  checkpoint(1, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"]),
  checkpoint(2, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"], "waiting"),
  checkpoint(3, ["input", "agent", "approval"], ["input-agent", "agent-approval", "approval-final"], ["final"]),
  checkpoint(4, ["input", "agent", "approval", "final"], ["input-agent", "agent-approval", "approval-final"], []),
  checkpoint(4, ["input", "agent", "approval", "final"], ["input-agent", "agent-approval", "approval-final"], [], "finished")
], { threadId: null }));

describe("a step's place counts the steps the map shows", () => {
  it("says step 2 of 4 for the agent of a 4-node run that waited for an approval", () => {
    expect(stepWhere(undefined, nodeStepPlace(approved(), "agent"))).toBe("step 2 of 4");
  });

  it("names the approval's wait and its approved run as one step, and the step after it as the next", () => {
    expect(nodeStepPlace(approved(), "approval")).toEqual({ step: 3, count: 4 });
    expect(nodeStepPlace(approved(), "approval", 2)).toEqual({ step: 3, count: 4 });
    expect(nodeStepPlace(approved(), "final")).toEqual({ step: 4, count: 4 });
  });

  it("the map's note at an earlier step counts the same way", () => {
    expect(mapOverlay({ run: approved(), graph: GREETER, selection: { step: 1, nodeId: undefined } }).earlierAt).toBe("step 2 of 4");
  });

  it("a run that waits for the approval still counts the wait as its step", () => {
    const waiting = runFromView(runView("waiting", [
      step("input", "input", 0, "hello"), step("agent", "agent", 1, { content: "Hi" }), { ...step("approval", "approval", 2, null), status: "waiting" }
    ], [
      checkpoint(0, ["input"], ["input-agent"], ["agent"]),
      checkpoint(1, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"]),
      checkpoint(2, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"], "waiting")
    ], { threadId: null }));
    expect(nodeStepPlace(waiting, "agent")).toEqual({ step: 2, count: 3 });
  });
});
