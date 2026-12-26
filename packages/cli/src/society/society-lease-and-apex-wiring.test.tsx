import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { createSocietyRegionLeaseRuntime } from "@omega/core";
import { EMPTY_SOCIETY_TREE } from "./contract.js";
import { foldSocietyEvent, foldSocietyTree } from "./fold-tree.js";
import {
  formatSocietyLeaseTag,
  SocietyActivityPanel,
} from "../chat/tui/components/SocietyActivityPanel.js";
import { defaultTuiTheme } from "../chat/tui/theme.js";
import {
  propagateApexToWorkerArgs,
  verifyDelegatedLaneDiffWithLeases,
} from "../delegated-work-lane-runner.js";
import { formatSocietyRun, type SocietyRunReport } from "../society-run-command.js";

describe("PR #4B CLI/TUI society lease telemetry and apex worker propagation", () => {
  it("propagates --apex into delegated worker runArgs when OMEGA_APEX_FALSIFIER=1 or OMEGA_APEX=1", () => {
    expect(propagateApexToWorkerArgs(["chat", "--json"], {})).toEqual(["chat", "--json"]);
    expect(propagateApexToWorkerArgs(["chat", "--json"], { OMEGA_APEX_FALSIFIER: "1" })).toEqual([
      "chat",
      "--json",
      "--apex",
    ]);
    expect(propagateApexToWorkerArgs(["chat", "--apex"], { OMEGA_APEX: "1" })).toEqual([
      "chat",
      "--apex",
    ]);
  });

  it("verifies delegated lane diffs against active region leases", () => {
    const runtime = createSocietyRegionLeaseRuntime({ roster: ["w1", "w2"] });
    runtime.coordinator.acquire("w1", [{ path: "src/a.ts", range: { startLine: 1, endLine: 10 } }]);
    const badDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -50,2 +50,3 @@",
      " ctx",
      "+new",
    ].join("\n");
    const verdict = verifyDelegatedLaneDiffWithLeases(runtime, "w1", badDiff);
    expect(verdict.ok).toBe(false);
    expect(verdict.violations.length).toBeGreaterThan(0);
  });

  it("folds lease events into SocietyTree and renders lease telemetry in SocietyActivityPanel", () => {
    expect(formatSocietyLeaseTag(undefined)).toBeUndefined();
    expect(formatSocietyLeaseTag({ active: 0, conflicts: 0 })).toBeUndefined();
    expect(formatSocietyLeaseTag({ active: 2, conflicts: 0 })).toBe(
      "leases: 2 active, 0 conflicts",
    );
    expect(formatSocietyLeaseTag({ active: 1, conflicts: 2, violations: 1 })).toBe(
      "leases: 1 active, 2 conflicts, 1 violations",
    );

    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "Ship feature" },
      { kind: "agent.start", nodeId: "root", agentId: "a1", label: "coder-1" },
      { kind: "lease", active: 2, conflicts: 0 },
    ]);
    expect(tree.regionLeases).toEqual({ active: 2, conflicts: 0 });

    const out =
      render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("leases: 2 active, 0 conflicts");

    const updated = foldSocietyEvent(EMPTY_SOCIETY_TREE, {
      kind: "lease",
      active: 1,
      conflicts: 1,
    });
    expect(updated.regionLeases).toEqual({ active: 1, conflicts: 1 });
  });

  it("prints region lease telemetry line in formatSocietyRun when present", () => {
    const report: SocietyRunReport = {
      route: "tree",
      goal: "Build module",
      model: "test-model",
      members: [],
      roles: [],
      usage: { inputTokens: 10, outputTokens: 20 },
      result: "ok",
      deliverable: true,
      terminatedBy: null,
      regionLeases: { active: 2, conflicts: 1 },
    };
    const text = formatSocietyRun(report);
    expect(text).toContain("Leases      : leases: 2 active, 1 conflicts");
  });
});
