import { describe, expect, it } from "vitest";
import {
  RELEASE_GATE_EXIT_BLOCKED,
  releaseGateExitCode,
  releaseGateExitReason
} from "./release-gate-exit.js";

describe("release gate exit law", () => {
  it("fails a blocked execution even without --check", () => {
    expect(releaseGateExitCode(
      { mode: "apply", status: "blocked", passed: false },
      { check: false }
    )).toBe(RELEASE_GATE_EXIT_BLOCKED);
  });

  it("fails an approved-but-blocked execution: approval does not apply anything", () => {
    expect(releaseGateExitCode(
      { mode: "apply", status: "pending_approval", passed: false },
      { check: false }
    )).toBe(RELEASE_GATE_EXIT_BLOCKED);
  });

  it("passes a preview that reported blocked, until --check opts into the gate", () => {
    expect(releaseGateExitCode(
      { mode: "dry_run", status: "blocked", passed: false },
      { check: false }
    )).toBe(0);
    expect(releaseGateExitCode(
      { mode: "dry_run", status: "blocked", passed: false },
      { check: true }
    )).toBe(RELEASE_GATE_EXIT_BLOCKED);
  });

  it("passes anything that passed, in either mode and under --check", () => {
    for (const mode of ["dry_run", "apply"] as const) {
      for (const check of [false, true]) {
        expect(releaseGateExitCode({ mode, status: "ready", passed: true }, { check })).toBe(0);
      }
    }
  });

  it("reads passed, not the status vocabulary, so a new refusing status still fails closed", () => {
    expect(releaseGateExitCode(
      { mode: "apply", status: "some_future_refusal", passed: false },
      { check: false }
    )).toBe(RELEASE_GATE_EXIT_BLOCKED);
  });

  it("explains a nonzero code and stays silent on a zero one", () => {
    expect(releaseGateExitReason(
      { mode: "apply", status: "blocked", passed: false },
      { check: false }
    )).toContain("Blocked execution");
    expect(releaseGateExitReason(
      { mode: "dry_run", status: "blocked", passed: false },
      { check: true }
    )).toContain("--check");
    expect(releaseGateExitReason(
      { mode: "apply", status: "ready", passed: true },
      { check: true }
    )).toBeUndefined();
  });
});
