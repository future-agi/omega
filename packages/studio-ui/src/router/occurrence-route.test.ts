// A node picked at one run of it (a story row, Why?, a Timing row) opens at the step that shows that run, never at a
// step an earlier pick left (UX audit run-graph-2). Picking the loop's first check sets the step that shows that run,
// and closing the step view keeps that step (the map stays at that moment). Timing's "Open this step" on a node that
// first ran later then opens it at its own run, not at the step left behind, where it had not run yet ("Not run in
// this turn").
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { nodeRecord, occurrenceStep } from "../node-panel/node-record.js";
import { stepCheckpoints } from "../run/run-model.js";
import type { ThreadRoute } from "./routes.js";
import { withNode, withNodeAt, withoutPanel } from "./selection.js";

const step = (nodeId: string, kind: string, status: string, superstep: number, extra: Record<string, unknown> = {}) =>
  ({ nodeId, kind, status, superstep, startedAt: "2026-10-31T10:00:00.000Z", endedAt: "2026-10-31T10:00:01.000Z", input: null, ...extra });
const cp = (superstep: number): StudioCheckpoint => ({
  id: `c${superstep}`, phase: "after_superstep", superstep, createdAt: "2026-10-31T10:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: [], state: { at: superstep }
});
const FIRST = "Your order A-1001 left the depot on Monday and should arrive by Thursday at the latest.";
const view = {
  status: "succeeded", checkpoints: [0, 1, 2, 3, 4, 5].map(cp),
  steps: [
    step("input", "input", "succeeded", 0, { input: { message: "Where is my order?" } }),
    step("draft", "agent", "succeeded", 1, { output: FIRST }),
    step("check", "tool", "succeeded", 2, { output: { ok: false, note: "too long" } }),
    step("draft", "agent", "succeeded", 3, { output: "Your order arrives Thursday." }),
    step("check", "tool", "succeeded", 4, { output: { ok: true } }),
    step("reply", "output", "succeeded", 5, { output: "Your order arrives Thursday." })
  ]
} as unknown as StudioRunView;
const strip = stepCheckpoints(view);
/** The route's step (1-based) that shows a node's `occurrence`-th run; undefined for its newest. */
const runStep = (nodeId: string, occurrence: number) => {
  const index = occurrenceStep(view, strip, nodeId, occurrence);
  return index === undefined ? undefined : index + 1;
};
const shown = (route: ThreadRoute) => nodeRecord(view, route.nodeId!, route.step === undefined ? undefined : strip[route.step - 1]);
const route: ThreadRoute = { kind: "thread", threadId: "t1", runId: "r1", xray: 0 };

describe("a node picked at one run of it", () => {
  it("opens from Timing at its own run, never at the step an earlier run's pick left behind", () => {
    const early = withNodeAt(route, "check", runStep("check", 1));
    expect(early).toMatchObject({ nodeId: "check", step: 3 });
    expect(shown(early)?.output).toEqual({ ok: false, note: "too long" });
    const closed = withoutPanel(early);
    expect(closed).toMatchObject({ nodeId: undefined, step: 3 });
    // Timing's Open this step on the reply (its only run, so its newest) selects no step: the reply's record is read.
    const later = withNodeAt(closed, "reply", runStep("reply", 1));
    expect(later).toMatchObject({ nodeId: "reply", step: undefined });
    expect(shown(later)?.output).toBe("Your order arrives Thursday.");
    // Keeping the step left behind (a map click does: the map stays at its moment) reads no record of the reply there.
    expect(withNode(closed, "reply").step).toBe(3);
    expect(nodeRecord(view, "reply", strip[2])).toBeUndefined();
  });

  it("opens an earlier run at the step that shows it, and the newest run with no step", () => {
    const first = withNodeAt(route, "draft", runStep("draft", 1));
    expect(first.step).toBe(2);
    expect(shown(first)?.output).toBe(FIRST);
    expect(withNodeAt(first, "draft", runStep("draft", 2))).toMatchObject({ nodeId: "draft", step: undefined });
  });
});
