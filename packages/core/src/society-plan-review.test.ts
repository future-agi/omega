import { describe, expect, it, vi } from "vitest";
import { runSociety } from "./society-runtime.js";
import { createMockDecompositionProvider } from "./society-tree.js";
import { SocietyPlanRejectedError } from "./society-plan-review.js";

const candidates = [
  { id: "a", name: "A", capabilities: "research explore" },
  { id: "b", name: "B", capabilities: "implement" },
  { id: "c", name: "C", capabilities: "review" },
];
const lanes = [
  { id: "inspect", objective: "Inspect evidence", role: "explore" as const, dependsOn: [], successCriterion: "inspected" },
  { id: "implement", objective: "Implement conclusion", role: "implement" as const, dependsOn: [], successCriterion: "implemented" },
  { id: "review", objective: "Review conclusion", role: "review" as const, dependsOn: ["inspect", "implement"], successCriterion: "reviewed" },
];

describe("runSociety reviewPlan rejection audit", () => {
  it("records the rejection in a trace and on the error, with no worker dispatch", async () => {
    const workerExecutor = vi.fn(async () => "must not run");
    const error = await runSociety("Inspect independent evidence", candidates, { societyId: "soc-reject" }, {
      decompositionProvider: createMockDecompositionProvider(lanes), workerExecutor,
      reviewPlan: () => ({ decision: "reject", reason: "out of scope" }),
    }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(SocietyPlanRejectedError);
    const rejected = error as SocietyPlanRejectedError;
    expect(rejected.reason).toBe("out of scope");
    expect(rejected.planReview).toEqual({ decision: "reject", reason: "out of scope",
      proposedSubtaskIds: lanes.map((lane) => lane.id), dispatchedSubtaskIds: [] });
    expect(rejected.trace.conversationId).toBe("soc-reject");
    expect(rejected.trace.events.map((event) => event.kind)).toEqual(["agent.society.formed", "agent.society.decision"]);
    expect(rejected.trace.events[1]?.metadata).toEqual({ kind: "plan-review", decision: "reject", reason: "out of scope",
      proposedSubtaskIds: lanes.map((lane) => lane.id), dispatchedSubtaskIds: [] });
    // Nothing was delegated: the planned lanes never reach the trace as tasks.
    expect(rejected.trace.events.some((event) => event.task !== undefined)).toBe(false);
    expect(workerExecutor).not.toHaveBeenCalled();
  });

  it("records an approval with the same event shape on the run's trace", async () => {
    const result = await runSociety("Inspect independent evidence", candidates, {}, {
      decompositionProvider: createMockDecompositionProvider(lanes), maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => `done ${subtaskId}`,
      reviewPlan: () => ({ decision: "approve" }),
    });
    expect(result.planReview).toEqual({ decision: "approve", proposedSubtaskIds: lanes.map((lane) => lane.id),
      dispatchedSubtaskIds: lanes.map((lane) => lane.id) });
    expect(result.trace.events.find((event) => event.metadata?.["kind"] === "plan-review")?.metadata)
      .toMatchObject({ decision: "approve", dispatchedSubtaskIds: lanes.map((lane) => lane.id) });
  });
});
