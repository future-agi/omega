import { describe, expect, it } from "vitest";
import {
  DEFAULT_WORKFLOW_RUN_STORE_PATH,
  WORKFLOW_RUN_STORE_OPTIONS,
  hasWorkflowRunStoreOptOut,
  workflowRunStoreHelpLines,
  workflowRunStorePath,
  workflowRunStoreUsageFragment,
  workflowRunStoreWritePath
} from "./workflow-run-store-path.js";

describe("workflow run store path", () => {
  it("gives readers and writers the same default (OMEGA-QA-018)", () => {
    expect(workflowRunStorePath([])).toBe(DEFAULT_WORKFLOW_RUN_STORE_PATH);
    expect(workflowRunStoreWritePath([])).toBe(DEFAULT_WORKFLOW_RUN_STORE_PATH);
  });

  it("honours an explicit store for both", () => {
    const args = ["--run-store", ".omega/workflow-runs.sqlite"];

    expect(workflowRunStorePath(args)).toBe(".omega/workflow-runs.sqlite");
    expect(workflowRunStoreWritePath(args)).toBe(".omega/workflow-runs.sqlite");
  });

  it("lets a caller opt out of persistence", () => {
    for (const flag of ["--no-run-store", "--no-store", "--ephemeral"]) {
      expect(hasWorkflowRunStoreOptOut([flag]), flag).toBe(true);
      expect(workflowRunStoreWritePath([flag]), flag).toBeUndefined();
      // Readers still know where history lives.
      expect(workflowRunStorePath([flag]), flag).toBe(DEFAULT_WORKFLOW_RUN_STORE_PATH);
    }
  });

  it("ignores a --run-store with no value", () => {
    expect(workflowRunStorePath(["--run-store", "--json"])).toBe(DEFAULT_WORKFLOW_RUN_STORE_PATH);
    expect(workflowRunStorePath(["--run-store"])).toBe(DEFAULT_WORKFLOW_RUN_STORE_PATH);
  });

  it("renders help from the same table the parser reads (WA-CLI2-002)", () => {
    const usage = workflowRunStoreUsageFragment();
    const lines = workflowRunStoreHelpLines().join("\n");

    for (const option of WORKFLOW_RUN_STORE_OPTIONS) {
      if (option.usage) {
        expect(usage, option.flag).toContain(option.flag);
      }
      expect(lines, option.flag).toContain(option.flag);
      expect(lines, option.flag).toContain(option.description);
      for (const alias of option.aliases ?? []) {
        expect(lines, alias).toContain(alias);
      }
    }
  });

  it("keeps every documented flag parseable", () => {
    for (const option of WORKFLOW_RUN_STORE_OPTIONS) {
      const args = option.kind === "value" ? [option.flag, "store.json"] : [option.flag];
      const parsed = option.kind === "value"
        ? workflowRunStoreWritePath(args)
        : workflowRunStoreWritePath(args);
      expect(option.kind === "value" ? parsed === "store.json" : parsed === undefined, option.flag).toBe(true);
    }
  });
});
