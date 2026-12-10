import { describe, expect, it } from "vitest";
import {
  OMEGA_ELASTIC_SOCIETY_TOOLS,
  OMEGA_FIXED_SOCIETY_TOOLS,
  OMEGA_TASK_DISTRIBUTION_TOOLS,
  omegaTaskDistributionInventory,
  presentToolNames,
} from "./task-distribution-catalog.js";

describe("task distribution catalog", () => {
  it("keeps the model-facing task-distribution tool inventory ordered", () => {
    expect(OMEGA_TASK_DISTRIBUTION_TOOLS).toEqual([
      "start_background_task",
      "inspect_background_tasks",
      "request_background_merge",
      "run_task_tree_direct",
      "run_task_tree_elastic",
      "run_task_tree_society",
      "delegate_to_society",
    ]);
    expect(OMEGA_FIXED_SOCIETY_TOOLS).toEqual([
      "delegate_to_society",
      "run_task_tree_society",
    ]);
    expect(OMEGA_ELASTIC_SOCIETY_TOOLS).toEqual([
      "run_task_tree_elastic",
      "advance_task_tree",
      "drive_task_tree",
      "run_task_tree",
    ]);
  });

  it("reports background, society, and direct lane readiness from visible tools", () => {
    const inventory = omegaTaskDistributionInventory(new Set([
      "run_task_tree",
      "start_background_task",
      "inspect_background_tasks",
      "run_task_tree_elastic",
      "delegate_to_society",
      "drive_task_tree",
    ]));

    expect(inventory).toMatchObject({
      background: {
        available: true,
        tools: ["start_background_task", "inspect_background_tasks"],
      },
      society: {
        available: true,
        fixedAvailable: true,
        elasticAvailable: true,
        tools: ["run_task_tree_elastic", "delegate_to_society"],
      },
      direct: {
        available: true,
        tools: ["run_task_tree", "drive_task_tree"],
      },
      distributionTools: [
        "start_background_task",
        "inspect_background_tasks",
        "run_task_tree_elastic",
        "delegate_to_society",
      ],
      threeLaneToolsReady: true,
    });
  });

  it("keeps readiness honest when the society lane is missing", () => {
    const inventory = omegaTaskDistributionInventory(["run_task_tree", "start_background_task"]);

    expect(inventory.threeLaneToolsReady).toBe(false);
    expect(inventory.background.available).toBe(true);
    expect(inventory.direct.available).toBe(true);
    expect(inventory.society.available).toBe(false);
  });

  it("returns present tools in expected order", () => {
    expect(presentToolNames(
      new Set(["run_task_tree_elastic", "start_background_task"]),
      OMEGA_TASK_DISTRIBUTION_TOOLS,
    )).toEqual(["start_background_task", "run_task_tree_elastic"]);
  });
});
