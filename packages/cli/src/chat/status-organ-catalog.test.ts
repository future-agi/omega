import { describe, expect, it } from "vitest";
import {
  REQUIRED_OMEGA_STATUS_ORGANS,
  missingOmegaStatusOrgans,
  omegaStatusOrganInventory,
  visibleStatusOrgans,
} from "./status-organ-catalog.js";

describe("status organ catalog", () => {
  it("keeps the full-stack required status organ inventory ordered and reusable", () => {
    expect(REQUIRED_OMEGA_STATUS_ORGANS).toEqual([
      "memory_status",
      "tooling_status",
      "society_status",
      "workflow_status",
      "harness_status",
      "framework_status",
      "component_status",
      "realtime_status",
      "safety_status",
    ]);
  });

  it("reports visible and missing status organs from any tool-name source", () => {
    const names = new Set([
      "run_task_tree",
      "component_status",
      "memory_status",
      "workflow_status",
      "organism_status",
    ]);

    expect(visibleStatusOrgans(names)).toEqual([
      "component_status",
      "memory_status",
      "organism_status",
      "workflow_status",
    ]);
    expect(missingOmegaStatusOrgans(names)).toEqual([
      "tooling_status",
      "society_status",
      "harness_status",
      "framework_status",
      "realtime_status",
      "safety_status",
    ]);
    expect(omegaStatusOrganInventory(names)).toMatchObject({
      ready: false,
      requiredStatusOrgans: [...REQUIRED_OMEGA_STATUS_ORGANS],
    });
  });
});
