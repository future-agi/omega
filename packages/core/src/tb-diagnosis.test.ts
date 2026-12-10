/**
 * tb-diagnosis.test.ts
 *
 * Falsifiable tests for the TB diagnosis aggregation + report. Pure functions,
 * no model, no I/O.
 *
 * Falsifiability matrix:
 * (1) verification fails 3x, decomposition 1x → byComponent.verification === 3
 *     AND worstComponent === "verification" AND worstComponent !== "decomposition"
 *     (the breaking component is attributed to X, not its neighbour).
 * (2) all-resolved set → failed === 0, worstComponent === undefined (clean
 *     trajectory blames no component — the negative case).
 * (3) rendered report contains the histogram AND the worst call-out, is
 *     non-empty, and names the components.
 * (4) determinism: same input → toEqual (aggregate) and identical string.
 * (5) tie-break is by canonical order, NOT input order (deterministic).
 * (6) failed-but-unattributed counts under unattributedFailures (failure never
 *     dropped, byComponent stays exactly TbComponent-keyed).
 */

import { describe, expect, it } from "vitest";
import {
  aggregateTbDiagnoses,
  renderTbDiagnosisReport,
  OMEGA_TB_DIAGNOSIS_PROTOCOL,
  TB_COMPONENT_ORDER,
  type TbDiagnosis,
} from "./tb-diagnosis.js";
import { OMEGA_TB_AGENT_TELEMETRY_PROTOCOL } from "./tb-agent-telemetry.js";

// ---------------------------------------------------------------------------
// Helpers — build canonical TbDiagnosis objects (all required fields present)
// ---------------------------------------------------------------------------

function pass(taskId: string, summary = "resolved"): TbDiagnosis {
  return {
    taskId,
    resolved: true,
    trajectory: [],
    summary,
    protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL,
  };
}

function fail(
  taskId: string,
  failedComponent?: TbDiagnosis["failedComponent"],
  summary = "failed",
): TbDiagnosis {
  const base: TbDiagnosis = {
    taskId,
    resolved: false,
    trajectory: failedComponent ? [failedComponent] : [],
    summary,
    protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL,
  };
  return failedComponent !== undefined
    ? { ...base, failedComponent }
    : base;
}

// ---------------------------------------------------------------------------
// (1) Component attribution: the breaking component is attributed to X
// ---------------------------------------------------------------------------

describe("aggregateTbDiagnoses — component attribution", () => {
  it("attributes 3 verification failures + 1 decomposition failure exactly, and names verification as worst (not decomposition)", () => {
    const diagnoses: TbDiagnosis[] = [
      fail("t1", "verification"),
      fail("t2", "verification"),
      fail("t3", "verification"),
      fail("t4", "decomposition"),
      pass("t5"),
    ];

    const agg = aggregateTbDiagnoses(diagnoses);

    // Exact failure counts per component.
    expect(agg.byComponent.verification).toBe(3);
    expect(agg.byComponent.decomposition).toBe(1);

    // Worst = the most-failing component.
    expect(agg.worstComponent).toBe("verification");

    // Negative: decomposition is NOT the worst even though it also failed.
    expect(agg.worstComponent).not.toBe("decomposition");

    // Roll-up counts.
    expect(agg.total).toBe(5);
    expect(agg.resolved).toBe(1);
    expect(agg.failed).toBe(4);
    expect(agg.protocol).toBe(OMEGA_TB_DIAGNOSIS_PROTOCOL);

    // Histogram is zero-filled for components that never failed.
    expect(agg.byComponent.tool_call).toBe(0);
    expect(agg.byComponent.reflection).toBe(0);

    // No unattributed failures.
    expect(agg.unattributedFailures).toBe(0);

    // Sum of histogram + unattributed === failed (no failure dropped, none double-counted).
    const sum = (Object.values(agg.byComponent) as number[]).reduce((a, b) => a + b, 0);
    expect(sum + agg.unattributedFailures).toBe(agg.failed);
  });

  it("flipping the dominant component flips worstComponent (attribution tracks the data, not a constant)", () => {
    const decompHeavy = aggregateTbDiagnoses([
      fail("a", "decomposition"),
      fail("b", "decomposition"),
      fail("c", "decomposition"),
      fail("d", "verification"),
    ]);
    expect(decompHeavy.worstComponent).toBe("decomposition");
    expect(decompHeavy.worstComponent).not.toBe("verification");
  });
});

// ---------------------------------------------------------------------------
// (2) All-resolved → no failure, no component blamed
// ---------------------------------------------------------------------------

describe("aggregateTbDiagnoses — clean trajectory", () => {
  it("all-resolved set has failed 0 and worstComponent undefined", () => {
    const agg = aggregateTbDiagnoses([pass("t1"), pass("t2"), pass("t3")]);

    expect(agg.total).toBe(3);
    expect(agg.resolved).toBe(3);
    expect(agg.failed).toBe(0);
    expect(agg.unattributedFailures).toBe(0);
    expect(agg.worstComponent).toBeUndefined();

    // exactOptionalPropertyTypes: the key is genuinely absent, not present=undefined.
    expect("worstComponent" in agg).toBe(false);

    // Every component present and zero.
    for (const component of TB_COMPONENT_ORDER) {
      expect(agg.byComponent[component]).toBe(0);
    }
  });

  it("empty input → all zero, undefined worst", () => {
    const agg = aggregateTbDiagnoses([]);
    expect(agg.total).toBe(0);
    expect(agg.resolved).toBe(0);
    expect(agg.failed).toBe(0);
    expect(agg.unattributedFailures).toBe(0);
    expect(agg.worstComponent).toBeUndefined();
    expect(agg.perTask).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (3) Rendered report: histogram + worst call-out, non-empty, names components
// ---------------------------------------------------------------------------

describe("renderTbDiagnosisReport", () => {
  it("contains the histogram, the worst call-out, and names the components", () => {
    const agg = aggregateTbDiagnoses([
      fail("t1", "verification", "tests failed to run"),
      fail("t2", "verification"),
      fail("t3", "verification"),
      fail("t4", "decomposition"),
      pass("t5", "clean pass"),
    ]);

    const report = renderTbDiagnosisReport(agg);

    expect(report.length).toBeGreaterThan(0);

    // Header with resolved/total.
    expect(report).toContain("Resolved: 1/5");

    // Histogram section present and names the failing components with counts.
    expect(report).toContain("Failures by component:");
    expect(report).toContain("verification");
    expect(report).toContain("decomposition");

    // Worst call-out present and names the worst component.
    expect(report).toContain("Fix next: verification");
    expect(report).toContain("3 failures");

    // Per-task one-liners present, in input order, with markers + blame.
    expect(report).toContain("[FAIL] t1 (verification)");
    expect(report).toContain("[FAIL] t4 (decomposition)");
    expect(report).toContain("[PASS] t5");
    expect(report).toContain("tests failed to run");

    // Ordering: t1 line appears before t4 line (input order preserved).
    expect(report.indexOf("t1")).toBeLessThan(report.indexOf("t4"));
  });

  it("all-resolved report says no component to fix and shows 100%", () => {
    const agg = aggregateTbDiagnoses([pass("ok1"), pass("ok2")]);
    const report = renderTbDiagnosisReport(agg);

    expect(report).toContain("Resolved: 2/2 (100%)");
    expect(report).toContain("Fix next: none");
    expect(report).not.toContain("Fix next: verification");
  });

  it("single failure is reported as '1 failure' (singular), not 'failures'", () => {
    const agg = aggregateTbDiagnoses([fail("solo", "reflection"), pass("ok")]);
    const report = renderTbDiagnosisReport(agg);
    expect(report).toContain("Fix next: reflection (1 failure).");
    expect(report).not.toContain("1 failures");
  });
});

// ---------------------------------------------------------------------------
// (4) Determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("same input produces toEqual aggregates and identical reports", () => {
    const input: TbDiagnosis[] = [
      fail("t1", "tool_call"),
      fail("t2", "verification"),
      fail("t3", "verification"),
      pass("t4"),
      fail("t5"), // unattributed → unattributedFailures
    ];

    const a = aggregateTbDiagnoses(input);
    const b = aggregateTbDiagnoses(input);

    expect(a).toEqual(b);
    expect(renderTbDiagnosisReport(a)).toBe(renderTbDiagnosisReport(b));
  });

  it("does not mutate its input array or elements", () => {
    const input: TbDiagnosis[] = [fail("t1", "verification"), pass("t2")];
    const snapshot = JSON.parse(JSON.stringify(input)) as TbDiagnosis[];
    aggregateTbDiagnoses(input);
    expect(input).toEqual(snapshot);
  });
});

// ---------------------------------------------------------------------------
// (5) Tie-break is by canonical order, not input order
// ---------------------------------------------------------------------------

describe("tie-break determinism", () => {
  it("breaks an equal-count tie by canonical order regardless of input order", () => {
    // verification (index 5) and reflection (index 6) each fail twice.
    // Canonical order puts verification before reflection, so verification wins
    // even though reflection appears FIRST in the input.
    const agg = aggregateTbDiagnoses([
      fail("r1", "reflection"),
      fail("r2", "reflection"),
      fail("v1", "verification"),
      fail("v2", "verification"),
    ]);
    expect(agg.byComponent.verification).toBe(2);
    expect(agg.byComponent.reflection).toBe(2);
    expect(agg.worstComponent).toBe("verification");
    expect(agg.worstComponent).not.toBe("reflection");
  });
});

// ---------------------------------------------------------------------------
// (6) Failed-but-unattributed → unattributedFailures (failure never dropped)
// ---------------------------------------------------------------------------

describe("unattributed failures", () => {
  it("counts a failed task with no failedComponent under unattributedFailures (not byComponent)", () => {
    const agg = aggregateTbDiagnoses([fail("mystery"), pass("ok")]);
    expect(agg.failed).toBe(1);
    expect(agg.unattributedFailures).toBe(1);
    // byComponent stays TbComponent-keyed: no component gets inflated.
    for (const component of TB_COMPONENT_ORDER) {
      expect(agg.byComponent[component]).toBe(0);
    }
    // worstComponent undefined because no attributed failures.
    expect(agg.worstComponent).toBeUndefined();
    // Invariant: sum(byComponent) + unattributed === failed.
    const sum = (Object.values(agg.byComponent) as number[]).reduce((a, b) => a + b, 0);
    expect(sum + agg.unattributedFailures).toBe(agg.failed);
  });

  it("FALSIFIABLE: histograms by rootCauseComponent, not the symptom break-point", () => {
    // Two tasks break at the verification gate but their real root cause is agent_loop
    // (wrong solution). The honest histogram must blame agent_loop, NOT verification —
    // otherwise the recursive loop chases proof-formatting forever.
    const verifSymptomRootedInSolving: TbDiagnosis = {
      taskId: "make-mips",
      resolved: false,
      failedComponent: "verification",
      rootCauseComponent: "agent_loop",
      trajectory: ["env_bootstrap", "agent_loop", "verification"],
      summary: "broke at verification, root cause agent_loop",
      protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL,
    };
    const agg = aggregateTbDiagnoses([
      verifSymptomRootedInSolving,
      { ...verifSymptomRootedInSolving, taskId: "schemelike" },
    ]);
    expect(agg.byComponent.agent_loop).toBe(2);
    expect(agg.byComponent.verification).toBe(0); // the gate is NOT blamed
    expect(agg.worstComponent).toBe("agent_loop");
    expect(agg.worstComponent).not.toBe("verification");
  });

  it("falls back to failedComponent when a diagnosis predates rootCauseComponent", () => {
    // Backward compatibility: older diagnoses without rootCauseComponent still count.
    const agg = aggregateTbDiagnoses([fail("legacy", "tool_call")]);
    expect(agg.byComponent.tool_call).toBe(1);
    expect(agg.worstComponent).toBe("tool_call");
  });

  it("unattributed failures do NOT influence worstComponent", () => {
    // 3 unattributed + 1 tool_call: tool_call (count=1) wins worst (not undefined)
    // because unattributed are excluded from the histogram.
    const agg = aggregateTbDiagnoses([
      fail("u1"),
      fail("u2"),
      fail("u3"),
      fail("tc", "tool_call"),
    ]);
    expect(agg.unattributedFailures).toBe(3);
    expect(agg.byComponent.tool_call).toBe(1);
    expect(agg.worstComponent).toBe("tool_call");
  });

  it("ignores failedComponent on a resolved task (resolved is authoritative)", () => {
    // A resolved task that carries a failedComponent must not contribute to any
    // failure count.
    const agg = aggregateTbDiagnoses([
      {
        taskId: "weird",
        resolved: true,
        failedComponent: "verification",
        trajectory: [],
        summary: "resolved despite annotation",
        protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL,
      },
    ]);
    expect(agg.failed).toBe(0);
    expect(agg.resolved).toBe(1);
    expect(agg.byComponent.verification).toBe(0);
    expect(agg.unattributedFailures).toBe(0);
    expect(agg.worstComponent).toBeUndefined();
  });
});
