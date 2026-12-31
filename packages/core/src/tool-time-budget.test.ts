// How long a tool call may take in a run that has a deadline: the rule itself, and what a result says about the time left.
import { describe, expect, it } from "vitest";
import {
  clampToolTimeoutMs,
  DEFAULT_MIN_TOOL_TIMEOUT_MS,
  toolMayStart,
  toolTimeBudgetNotice,
  toolTimeBudgetOf,
  toolTimeoutCeilingMs,
  type ToolTimeBudget,
} from "./tool-time-budget.js";

const budget = (
  remainingBudgetMs: number,
  finalizationReserveMs = 60_000,
  minToolTimeoutMs = 5_000,
): ToolTimeBudget => ({
  remainingBudgetMs,
  finalizationReserveMs,
  minToolTimeoutMs,
});

describe("the ceiling: max(minToolTimeoutMs, remainingBudgetMs - finalizationReserveMs)", () => {
  it.each([
    // remaining, reserve, floor, ceiling
    [600_000, 60_000, 5_000, 540_000],
    [90_000, 60_000, 5_000, 30_000],
    [65_001, 60_000, 5_000, 5_001],
    [65_000, 60_000, 5_000, 5_000],
    [64_999, 60_000, 5_000, 5_000],
    [60_000, 60_000, 5_000, 5_000],
    [1_000, 60_000, 5_000, 5_000],
    [0, 60_000, 5_000, 5_000],
    [-10_000, 60_000, 5_000, 5_000],
    [90_000, 0, 0, 90_000],
    [30_000, 60_000, 0, 0],
    [90_000.9, 60_000, 5_000, 30_000],
  ])("remaining %d, reserve %d, floor %d: %d", (remaining, reserve, floor, ceiling) => {
    expect(toolTimeoutCeilingMs(budget(remaining, reserve, floor))).toBe(ceiling);
  });

  it.each([
    [budget(Number.NaN)],
    [budget(Number.POSITIVE_INFINITY)],
    [budget(1, Number.NaN)],
    [budget(1, -1)],
    [budget(1, 1, -1)],
  ])("refuses %j", (bad) => {
    expect(() => toolTimeoutCeilingMs(bad)).toThrow(RangeError);
  });
});

describe("the limit a call runs with", () => {
  it("keeps the call's own limit when it fits", () => {
    expect(clampToolTimeoutMs(20_000, budget(90_000))).toEqual({
      timeoutMs: 20_000,
      clamped: false,
    });
    expect(clampToolTimeoutMs(30_000, budget(90_000))).toEqual({
      timeoutMs: 30_000,
      clamped: false,
    });
  });

  it("cuts a longer one, and one that is not there", () => {
    expect(clampToolTimeoutMs(300_000, budget(90_000))).toEqual({
      timeoutMs: 30_000,
      clamped: true,
    });
    expect(clampToolTimeoutMs(30_001, budget(90_000))).toEqual({
      timeoutMs: 30_000,
      clamped: true,
    });
    expect(clampToolTimeoutMs(undefined, budget(90_000))).toEqual({
      timeoutMs: 30_000,
      clamped: true,
    });
    expect(clampToolTimeoutMs(0, budget(90_000))).toEqual({ timeoutMs: 30_000, clamped: true });
  });

  it("never goes below the floor, and never raises a call's own shorter limit to it", () => {
    expect(clampToolTimeoutMs(300_000, budget(10_000))).toEqual({
      timeoutMs: 5_000,
      clamped: true,
    });
    expect(clampToolTimeoutMs(800, budget(10_000))).toEqual({ timeoutMs: 800, clamped: false });
  });

  it.each([undefined, 0, 1, 120_000, 300_000])(
    "without a deadline leaves %s as it is",
    (requested) => {
      expect(clampToolTimeoutMs(requested, undefined)).toEqual({
        timeoutMs: requested,
        clamped: false,
      });
    },
  );
});

describe("whether a call may start", () => {
  it.each([
    ["time left", budget(90_000), true],
    ["in the reserve, with a floor", budget(10_000), true],
    ["in the reserve, without a floor", budget(10_000, 60_000, 0), false],
    ["past the deadline", budget(0), false],
    ["long past it", budget(-1), false],
  ] as const)("%s", (_title, left, may) => {
    expect(toolMayStart(left)).toBe(may);
  });
});

describe("the budget in a tool's context", () => {
  it("is absent without a deadline", () => {
    expect(toolTimeBudgetOf({})).toBeUndefined();
    expect(
      toolTimeBudgetOf({ commandTimeoutReserveMs: 5_000, minToolTimeoutMs: 1_000 }),
    ).toBeUndefined();
  });

  it("reads the time left, the reserve (120 s by default) and the floor (none by default)", () => {
    expect(toolTimeBudgetOf({ deadlineAtMs: 100_000 }, 40_000)).toEqual(budget(60_000, 120_000, 0));
    expect(
      toolTimeBudgetOf(
        { deadlineAtMs: 100_000, commandTimeoutReserveMs: 9_000, minToolTimeoutMs: 700 },
        40_000,
      ),
    ).toEqual(budget(60_000, 9_000, 700));
  });

  it.each([
    { deadlineAtMs: Number.NaN },
    { deadlineAtMs: 1, commandTimeoutReserveMs: -1 },
    { deadlineAtMs: 1, commandTimeoutReserveMs: Number.NaN },
    { deadlineAtMs: 1, minToolTimeoutMs: -1 },
  ])("refuses %j", (context) => {
    expect(() => toolTimeBudgetOf(context, 0)).toThrow("Invalid command deadline or reserve.");
  });
});

describe("the notice", () => {
  it("says nothing while there is plenty of time", () => {
    expect(toolTimeBudgetNotice(budget(600_000))).toBeUndefined();
    expect(toolTimeBudgetNotice(budget(120_001))).toBeUndefined();
  });

  it("starts at twice the reserve, with what the next call would get", () => {
    expect(toolTimeBudgetNotice(budget(120_000))).toEqual({
      remainingBudgetMs: 120_000,
      finalizationReserveMs: 60_000,
      nextToolTimeoutMs: 60_000,
      phase: "approaching",
      message:
        "About 120 s of this run are left, and the last 60 s are kept for the final answer. " +
        "Save the best result you have before you go on; a call started now gets at most 60 s.",
    });
  });

  it("asks for the answer once the reserve has begun", () => {
    const notice = toolTimeBudgetNotice(budget(60_000));
    expect(notice).toMatchObject({
      phase: "reserve",
      nextToolTimeoutMs: DEFAULT_MIN_TOOL_TIMEOUT_MS,
    });
    expect(notice?.message).toBe(
      "About 60 s of this run are left: the time kept for the final answer. Save the best result you have now and give your final answer.",
    );
    expect(toolTimeBudgetNotice(budget(-3_000))).toMatchObject({
      phase: "reserve",
      remainingBudgetMs: 0,
      nextToolTimeoutMs: 0,
    });
  });

  it("always follows a call that the deadline ended early", () => {
    const notice = toolTimeBudgetNotice(budget(600_000), true);
    expect(notice).toMatchObject({ phase: "cut", nextToolTimeoutMs: 540_000 });
    expect(notice?.message).toMatch(/^The run's deadline ended this call early\. About 600 s/u);
  });
});
