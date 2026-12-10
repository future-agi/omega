import { describe, expect, it } from "vitest";
import { evaluateCondition } from "./workflow-scheduling.js";
import { validateAgentWorkflow } from "./workflow.js";
import type { AgentWorkflow, AgentWorkflowCondition } from "./workflow.js";

const out = { tier: "Urgent", n: "5", score: 7, flag: true };

describe("edge conditions compose and compare", () => {
  it.each<[string, AgentWorkflowCondition, boolean]>([
    ["all matches when every part matches", { all: [{ path: "output.score", gt: 5 }, { path: "output.flag", equals: true }] }, true],
    ["all misses when one part misses", { all: [{ path: "output.score", gt: 5 }, { path: "output.flag", equals: false }] }, false],
    ["any matches when one part matches", { any: [{ path: "output.score", lt: 1 }, { path: "output.flag", equals: true }] }, true],
    ["any misses when none match", { any: [{ path: "output.score", lt: 1 }, { path: "output.flag", equals: false }] }, false],
    ["a nested not inverts its part", { all: [{ all: [{ path: "output.score", gt: 5 }], not: true }] }, false],
    ["gt is strict", { path: "output.score", gt: 7 }, false],
    ["gte includes the bound", { path: "output.score", gte: 7 }, true],
    ["lt below the bound", { path: "output.score", lt: 8 }, true],
    ["lte at the bound", { path: "output.score", lte: 6 }, false],
    ["a numeric string compares as a number", { path: "output.n", gte: 5 }, true],
    ["a non-numeric value never satisfies a comparison", { path: "output.tier", gt: 0 }, false],
    ["ignoreCase equals", { path: "output.tier", equals: "urgent", ignoreCase: true }, true],
    ["equals stays case-sensitive by default", { path: "output.tier", equals: "urgent" }, false],
    ["coerce equals matches a string to a number", { path: "output.n", equals: 5, coerce: true }, true],
    ["equals stays type-exact by default", { path: "output.n", equals: 5 }, false]
  ])("%s", (_name, condition, expected) => {
    expect(evaluateCondition(condition, out)).toBe(expected);
  });

  it("an inherited all or gt on Object.prototype is not read", () => {
    Object.defineProperty(Object.prototype, "all", { value: [{ equals: 1 }], configurable: true });
    Object.defineProperty(Object.prototype, "gt", { value: 100, configurable: true });
    try {
      expect(evaluateCondition({ path: "output.score" }, out)).toBe(true);
    } finally {
      Reflect.deleteProperty(Object.prototype, "all");
      Reflect.deleteProperty(Object.prototype, "gt");
    }
  });

  it("validation refuses a malformed all, any or comparison", () => {
    const wf = (condition: unknown): AgentWorkflow => ({
      id: "w", name: "w", entryNodeIds: ["a"],
      nodes: [{ id: "a", kind: "tool", config: { tool: "t" } }, { id: "b", kind: "tool", config: { tool: "t" } }],
      edges: [{ id: "e", source: "a", target: "b", condition } as never]
    });
    const bad = (c: unknown) => validateAgentWorkflow(wf(c)).some((i) => i.severity === "error" && /Condition/.test(i.message));
    expect(bad({ all: "x" })).toBe(true);
    expect(bad({ any: [1] })).toBe(true);
    expect(bad({ path: "output.v", gt: "5" })).toBe(true);
    expect(bad({ all: [{ path: "output.v", gt: 1 }] })).toBe(false);
  });
});
