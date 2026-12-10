// The next-action advice society_status gives: each branch is a different state of the three lanes and the receipt.
import { describe, expect, it } from "vitest";
import { omegaTaskDistributionInventory } from "../task-distribution-catalog.js";
import { omegaTaskTreeCoreInventory } from "../task-tree-core-catalog.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import { societyStatusNextActions } from "./actions.js";

const ALL = ["start_background_task", "inspect_background_tasks", "request_background_merge", "run_task_tree_direct", "run_task_tree_elastic", "run_task_tree_society", "delegate_to_society", "run_task_tree", "drive_task_tree", "inspect_task_tree", "advance_task_tree", "schedule_task"];

function advise(toolNames: readonly string[], receipt?: unknown): readonly string[] {
  const names = new Set(toolNames);
  return societyStatusNextActions({
    names,
    taskTree: omegaTaskTreeCoreInventory(names),
    distribution: omegaTaskDistributionInventory(names),
    ...(receipt !== undefined ? { receipt: receipt as ChatWorkflowTurnReceipt } : {})
  });
}
const receipt = (over: { routeMode?: string; taskTree?: Record<string, unknown>; society?: Record<string, unknown>; suggestedTool?: string; classifierRoute?: string } = {}) => ({
  routeMode: over.routeMode ?? "direct",
  classifier: { route: over.classifierRoute ?? "direct" },
  execution: {
    modelTurn: true,
    ...(over.suggestedTool !== undefined ? { suggestedTool: over.suggestedTool } : {}),
    taskTree: { expected: false, toolCalled: false, ...over.taskTree },
    ...(over.society !== undefined ? { society: over.society } : {})
  }
});

describe("societyStatusNextActions without a receipt", () => {
  it("names the missing lanes, and points at the society tools when society is the missing one", () => {
    const noSociety = advise(["start_background_task", "run_task_tree_direct"]);
    expect(noSociety[0]).toMatch(/incomplete \(missing society\)/);
    expect(noSociety[1]).toMatch(/Attach run_task_tree_elastic or run_task_tree_society\/delegate_to_society/);
    const noBackground = advise(["run_task_tree_direct", "delegate_to_society"]);
    expect(noBackground).toHaveLength(1);
    expect(noBackground[0]).toMatch(/missing background/);
  });

  it("with every lane visible, asks for run_task_tree, or says to stay direct, or reports a core gap", () => {
    expect(advise(ALL)[0]).toMatch(/call run_task_tree before claiming society execution/);
    const lanesButNoCore = ["start_background_task", "run_task_tree_direct", "delegate_to_society"];
    expect(advise(lanesButNoCore)[0]).toMatch(/Task-tree core tools are incomplete \(missing run_task_tree, drive_task_tree, inspect_task_tree\)/);
    const coreNoRun = ["start_background_task", "run_task_tree_direct", "delegate_to_society", "drive_task_tree", "inspect_task_tree"];
    // run_task_tree is a core tool, so without it the core is incomplete rather than "stay direct"
    expect(advise(coreNoRun)[0]).toMatch(/missing run_task_tree/);
  });
});

describe("societyStatusNextActions with a receipt", () => {
  it("a merge that is pending asks for the background merge first", () => {
    const actions = advise(ALL, receipt({ taskTree: { mergePendingTaskIds: ["bg-7"] } }));
    expect(actions).toEqual(["Call request_background_merge with id bg-7 before claiming society/task-distribution completion."]);
    // without the tool, the advice moves on rather than telling the model to call a tool it lacks
    const without = advise(ALL.filter((n) => n !== "request_background_merge"), receipt({ taskTree: { mergePendingTaskIds: ["bg-7"] } }));
    expect(without[0]).not.toMatch(/request_background_merge with id/);
  });

  it("a society-relevant workflow with no society evidence must not be claimed as integrated", () => {
    const actions = advise(ALL, receipt({ routeMode: "society" }));
    expect(actions).toEqual(["Do not claim society integration from planned society nodes alone; run an elastic/delegated society node or inspect member-tool evidence."]);
    expect(advise(ALL, receipt({ society: { expected: true } }))[0]).toMatch(/Do not claim society integration/);
    expect(advise(ALL, receipt({ taskTree: { laneMix: { societyLaneCount: 2 } } }))[0]).toMatch(/Do not claim society integration/);
  });

  it("a full-organism workflow is held to lane coverage, direct evidence and completion in that order", () => {
    const base = { routeMode: "organism", society: { expected: true, engaged: true } };
    expect(advise(ALL, receipt({ ...base, taskTree: { expected: true, laneMix: { societyLaneCount: 1, directLaneCount: 0, backgroundLaneCount: 0, fullOrganismLaneMix: false } } }))[0]).toMatch(/three-lane organism breakdown/);
    const lanesFull = { laneMix: { societyLaneCount: 1, directLaneCount: 1, backgroundLaneCount: 1, fullOrganismLaneMix: true } };
    expect(advise(ALL, receipt({ ...base, taskTree: { expected: true, ...lanesFull } }))[0]).toMatch(/direct coordinator coverage/);
    const direct = advise(ALL, receipt({ ...base, taskTree: { expected: true, toolCalled: true, ok: true, ...lanesFull } }));
    expect(direct).toEqual(["Do not claim direct coordinator coverage until a direct task-tree node has executed or the task tree is complete."]);
  });

  it("falls back to grounding advice when nothing is wrong", () => {
    expect(advise(ALL, receipt())[0]).toBe("Use society_status for society/tool posture, then ground completion claims in workflow_status and task-tree receipts.");
  });

  it("execution capabilities that lack a route stop a full-capability claim", () => {
    const actions = advise(ALL, receipt({ taskTree: { executionCapabilities: { background: false, direct: true, society: false } } }));
    expect(actions[0]).toMatch(/Do not claim full Omega society\/task-distribution execution until executionCapabilities show background, direct/);
  });
});
