import { describe, expect, it } from "vitest";
import {
  OMEGA_TASK_TREE_CORE_TOOLS,
  OMEGA_TASK_TREE_ORGANISM_ENTRYPOINT_TOOLS,
  OMEGA_TASK_TREE_WORKFLOW_CAPABILITY_TOOLS,
  missingTaskTreeCoreTools,
  omegaTaskTreeCoreInventory,
} from "./task-tree-core-catalog.js";

describe("task-tree core catalog", () => {
  it("keeps required core, entrypoint, and workflow tool lists ordered", () => {
    expect(OMEGA_TASK_TREE_CORE_TOOLS).toEqual([
      "run_task_tree",
      "drive_task_tree",
      "inspect_task_tree",
    ]);
    expect(OMEGA_TASK_TREE_ORGANISM_ENTRYPOINT_TOOLS).toEqual([
      "run_task_tree",
      "drive_task_tree",
      "advance_task_tree",
      "dispatch_task_tree",
    ]);
    expect(OMEGA_TASK_TREE_WORKFLOW_CAPABILITY_TOOLS).toEqual([
      "workflow_status",
      "run_task_tree",
      "drive_task_tree",
      "inspect_task_tree",
    ]);
  });

  it("reports core readiness and missing tools from visible tool names", () => {
    const inventory = omegaTaskTreeCoreInventory(new Set([
      "workflow_status",
      "run_task_tree",
      "advance_task_tree",
    ]));

    expect(inventory).toEqual({
      coreTools: ["run_task_tree"],
      organismEntrypoints: ["run_task_tree", "advance_task_tree"],
      workflowCapabilityTools: ["workflow_status", "run_task_tree"],
      missingCoreTools: ["drive_task_tree", "inspect_task_tree"],
      coreReady: false,
    });
    expect(missingTaskTreeCoreTools(["run_task_tree", "drive_task_tree", "inspect_task_tree"])).toEqual([]);
  });
});
