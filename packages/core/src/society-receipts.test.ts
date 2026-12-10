import { describe, expect, it } from "vitest";
import { runSociety } from "./society-runtime.js";
import { createMockDecompositionProvider } from "./society-tree.js";
import { createAgentOrchestrationReceipt } from "./agent-orchestration.js";
import { createAgentSocietySessionReceiptsFromTrace } from "./agent-society-session.js";
import { planSocietyDispatch } from "./tb-task-decomposition.js";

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
const goal = "Inspect independent evidence";

async function run(failLane?: string) {
  return runSociety(goal, candidates, {}, {
    decompositionProvider: createMockDecompositionProvider(lanes), maxPeerRounds: 0,
    workerExecutor: async ({ subtaskId }) => {
      if (subtaskId === failLane) throw new Error(`failed ${subtaskId}`);
      return `done ${subtaskId}`;
    },
  });
}

describe("runSociety receipts agree with status", () => {
  it("reads ready on both receipts when every lane finished", async () => {
    const result = await run();
    expect(result.status).toBe("completed");
    expect(result.orchestrationReceipt.status).toBe("ready");
    expect(result.societyReceiptBundle.blockedCount).toBe(0);
    expect(result.societyReceiptBundle.readyCount).toBe(1);
    const decision = result.trace.events.find((event) => event.decision !== undefined)?.decision;
    expect(decision).toMatchObject({ societyId: result.societyId, status: "approved", outcome: "merged",
      metadata: { source: "society-runtime" } });
    // One contribution per finished lane, from the member that ran it, citing the lane's artifact.
    const contributions = result.trace.events.flatMap((event) => event.deliberation !== undefined ? [event.deliberation] : []);
    expect(contributions.map((contribution) => [contribution.metadata?.["subtaskId"], contribution.stance]))
      .toEqual(lanes.map((lane) => [lane.id, "support"]));
    expect(contributions.map((contribution) => contribution.from.id))
      .toEqual(lanes.map((lane) => result.subtaskExecution?.find((entry) => entry.subtaskId === lane.id)?.assignee));
    expect(contributions[0]?.evidenceRefs).toEqual(["artifact:inspect"]);
  });

  it("reads blocked on both receipts when a lane failed, with no acceptance decision", async () => {
    const result = await run("review");
    expect(result.status).not.toBe("completed");
    expect(result.orchestrationReceipt.status).toBe("blocked");
    expect(result.societyReceiptBundle.readyCount).toBe(0);
    expect(result.societyReceiptBundle.receipts[0]?.issues.map((issue) => issue.code)).toContain("missing_decision");
    expect(result.trace.events.some((event) => event.decision !== undefined)).toBe(false);
    const stances = result.trace.events.flatMap((event) => event.deliberation !== undefined
      ? [[event.deliberation.metadata?.["subtaskId"], event.deliberation.stance]] : []);
    expect(stances).toContainEqual(["review", "block"]);
  });

  it.each([false, true])("replays both receipts from the returned trace (a lane failed: %s)", async (failed) => {
    const result = await run(failed ? "review" : undefined);
    const plan = planSocietyDispatch({ mode: "society", subtasks: lanes, rationale: "replay" }).orchestrationPlan;
    const replay = createAgentOrchestrationReceipt({ plan, trace: result.trace,
      evidenceRefs: result.orchestrationReceipt.evidenceRefs, generatedAt: result.orchestrationReceipt.generatedAt });
    expect(replay.status).toBe(result.orchestrationReceipt.status);
    expect(replay.issues).toEqual(result.orchestrationReceipt.issues);
    const bundle = createAgentSocietySessionReceiptsFromTrace({ trace: result.trace,
      generatedAt: result.societyReceiptBundle.generatedAt, includeSocietyIds: [result.societyId] });
    expect(bundle).toEqual(result.societyReceiptBundle);
  });

  it("meets quorum in a one-role society", async () => {
    const result = await runSociety(goal, candidates, {}, {
      decompositionProvider: createMockDecompositionProvider(lanes.slice(0, 1)), maxPeerRounds: 0,
      roles: [{ name: "researcher", description: "research and explore" }],
      workerExecutor: async ({ subtaskId }) => `done ${subtaskId}`,
    });
    expect(result.status).toBe("completed");
    const formed = result.trace.events.find((event) => event.kind === "agent.society.formed")?.society;
    expect(formed?.policy?.quorum).toBe(1);
    expect(result.societyReceiptBundle.receipts[0]?.issues.map((issue) => issue.code)).not.toContain("quorum_not_met");
    expect(result.societyReceiptBundle.blockedCount).toBe(0);
  });

  it("reads ready on a completed run where a seated member ran no lane: that member abstains", async () => {
    // Two research lanes for a researcher and a reviewer: the reviewer's seat has nothing to run.
    const result = await runSociety(goal, candidates, {}, {
      decompositionProvider: createMockDecompositionProvider([
        { id: "pricing", objective: "List the prices", role: "explore", dependsOn: [], successCriterion: "listed" },
        { id: "limits", objective: "List the limits", role: "explore", dependsOn: [], successCriterion: "listed" },
      ]),
      maxPeerRounds: 0,
      roles: [
        { name: "researcher", description: "research explore", required: true },
        { name: "reviewer", description: "review", required: true },
      ],
      workerExecutor: async ({ subtaskId }) => `done ${subtaskId}`,
    });
    expect(result.status).toBe("completed");
    const formed = result.trace.events.find((event) => event.kind === "agent.society.formed")?.society;
    const workers = new Set(result.subtaskExecution?.map((entry) => entry.assignee));
    const idle = formed?.members.filter((member) => !workers.has(member.endpoint.id)) ?? [];
    expect(idle.map((member) => member.role)).toEqual(["reviewer"]);

    // The idle member is recorded present, abstaining, with no evidence; the decision counts every seat.
    const contributions = result.trace.events.flatMap((event) => event.deliberation !== undefined ? [event.deliberation] : []);
    const abstained = contributions.filter((contribution) => contribution.stance === "abstain");
    expect(abstained.map((contribution) => contribution.from.id)).toEqual([idle[0]!.endpoint.id]);
    expect(abstained[0]).toMatchObject({ metadata: { source: "society-runtime", role: "reviewer", state: "no_lane" } });
    expect(abstained[0]?.evidenceRefs).toBeUndefined();
    const decision = result.trace.events.find((event) => event.decision !== undefined)?.decision;
    expect([decision?.participantCount, decision?.eligibleCount]).toEqual([2, 2]);
    expect(decision?.evidenceRefs).toContain(abstained[0]!.id);

    expect(result.orchestrationReceipt.status).toBe("ready");
    expect(result.societyReceiptBundle.receipts[0]?.issues.map((issue) => issue.code) ?? [])
      .not.toEqual(expect.arrayContaining(["required_member_absent"]));
    expect([result.societyReceiptBundle.readyCount, result.societyReceiptBundle.blockedCount]).toEqual([1, 0]);
    const replay = createAgentSocietySessionReceiptsFromTrace({ trace: result.trace,
      generatedAt: result.societyReceiptBundle.generatedAt, includeSocietyIds: [result.societyId] });
    expect(replay).toEqual(result.societyReceiptBundle);
  });

  it("records no abstention on a run that did not complete", async () => {
    const result = await run("review");
    expect(result.status).not.toBe("completed");
    const stances = result.trace.events.flatMap((event) => event.deliberation !== undefined ? [event.deliberation.stance] : []);
    expect(stances).not.toContain("abstain");
  });
});
