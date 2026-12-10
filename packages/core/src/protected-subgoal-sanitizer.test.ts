import { describe, expect, it } from "vitest";
import { safeScratchPath, sanitizeProtectedSubgoal, sanitizeProtectedSubgoals } from "./protected-subgoal-sanitizer.js";

describe("protected subgoal sanitizer", () => {
  it("rewrites reserved grader-looking paths into scratch check paths", () => {
    expect(safeScratchPath("/app/test_filter.py")).toBe("/app/_omega_work/check_filter.py");
    expect(safeScratchPath("/app/test-filter.py")).toBe("/app/_omega_work/check-filter.py");
    expect(safeScratchPath("run-tests.sh")).toBe("/app/_omega_work/check_run.sh");
    expect(safeScratchPath("/app/tests/cases.py")).toBe("/app/_omega_work/cases.py");
  });

  it("sanitizes a model subgoal and appends the scratch-path rule", () => {
    const res = sanitizeProtectedSubgoal("Create /app/test_filter.py and run it.");
    expect(res.changed).toBe(true);
    expect(res.goal).toContain("/app/_omega_work/check_filter.py");
    expect(res.goal).toContain("Never create tests/");
  });

  it("sanitizes tests directories with or without /app prefixes", () => {
    expect(sanitizeProtectedSubgoal("Create tests/filter_cases.py.").goal).toContain("/app/_omega_work/filter_cases.py");
    expect(sanitizeProtectedSubgoal("Create /app/tests.").goal).toContain("/app/_omega_work/check_artifact.py");
    expect(sanitizeProtectedSubgoal("Create ./test/cases.py.").goal).toContain("/app/_omega_work/cases.py");
  });

  it("preserves already-safe subgoals", () => {
    const subgoals = [{ goal: "Create /app/filter.py" }, { goal: "Create /app/_omega_work/check_cases.py" }];
    const res = sanitizeProtectedSubgoals(subgoals);
    expect(res.changed).toBe(0);
    expect(res.subgoals).toEqual(subgoals);
  });
});
