import { FORMAT_QUESTIONS, formatSurvivalRate } from "@omega/core/harness-os-memory-eval";
import { describe, expect, it } from "vitest";
import { runFormatArm, runFormatLane } from "./memory-format-lane.js";

describe("format lane (real in-memory store, real connectors)", () => {
  it("the connector door keeps every fact intact; the raw-text door loses the binary/structured ones", async () => {
    const before = await runFormatArm("file-text", [1, 5, 10]);
    const after = await runFormatArm("connector", [1, 5, 10]);
    expect(after.scores).toHaveLength(FORMAT_QUESTIONS.length);
    expect(formatSurvivalRate(after.scores)).toBe(1);
    expect(formatSurvivalRate(before.scores)).toBeLessThan(1);
    expect(formatSurvivalRate(before.scores)).toBeGreaterThan(0);
    // the lost facts are exactly those the connector arm recovered
    const lost = before.scores.filter((s) => !s.survives).map((s) => s.questionId);
    expect(lost.length).toBeGreaterThan(0);
    for (const id of lost) expect(after.scores.find((s) => s.questionId === id)?.survives).toBe(true);
  });
  it("tenants never leak into each other in either arm", async () => {
    for (const arm of ["file-text", "connector"] as const) {
      const out = await runFormatArm(arm, [10]);
      expect(out.leaks).toBe(0);
      expect(out.recordCount).toBeGreaterThan(0);
    }
  });
  it("runFormatLane emits one report per arm carrying the must-be-zero leak metric and a denominator", async () => {
    const reports = await runFormatLane([5]);
    expect(reports.map((r) => r.split)).toEqual(["v1/file-text", "v1/connector"]);
    for (const r of reports) {
      expect(r.metrics.find((m) => m.name.includes("cross-tenant"))?.value).toBe(0);
      expect(r.denominator.scored).toBe(FORMAT_QUESTIONS.length);
    }
    const survives = reports.map((r) => r.metrics[0]?.value as number);
    expect(survives[1]).toBeGreaterThan(survives[0] as number);
  });
});
