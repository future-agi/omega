import { describe, expect, it } from "vitest";

import type { ActionLesson } from "./action-lesson.js";
import { runPerAgentRsiCycle, type ForgeAttemptResult } from "./per-agent-rsi.js";

function lesson(key: string, commands: string[]): ActionLesson {
  return { key, title: key, summary: "", commands, tags: [key, "action-lesson"] };
}

const RECURRING = Array.from({ length: 4 }, () => lesson("nightly-rollup", ["psql -c q", "python roll.py"]));

describe("per-agent RSI cycle", () => {
  it("forges the most-recurring stable pattern and reports it (learn → decide → forge)", async () => {
    const forgeCalls: string[] = [];
    const report = await runPerAgentRsiCycle("agent-1", {
      recallLessons: () => RECURRING,
      forge: async (c): Promise<ForgeAttemptResult> => { forgeCalls.push(c.key); return { applied: true, registeredName: `tool_${c.key}` }; }
    });
    expect(report.candidates.map((c) => c.key)).toContain("nightly-rollup");
    expect(forgeCalls).toEqual(["nightly-rollup"]); // one forge (default budget 1)
    expect(report.forged).toEqual([{ key: "nightly-rollup", registeredName: "tool_nightly-rollup" }]);
  });

  it("does not adopt a tool whose forge fails its gate (applied:false)", async () => {
    const report = await runPerAgentRsiCycle("agent-1", {
      recallLessons: () => RECURRING,
      forge: async (): Promise<ForgeAttemptResult> => ({ applied: false })
    });
    expect(report.forged).toEqual([]);
    expect(report.candidates.length).toBe(1); // it WAS a candidate, just not adopted
  });

  it("never throws when a single forge errors; keeps going", async () => {
    const report = await runPerAgentRsiCycle("agent-1", {
      recallLessons: () => RECURRING,
      forge: async () => { throw new Error("codegen down"); }
    });
    expect(report.forged).toEqual([]);
  });

  it("no recurring pattern ⇒ nothing forged (a one-off agent is unchanged)", async () => {
    const report = await runPerAgentRsiCycle("agent-1", {
      recallLessons: () => [lesson("a", ["x"]), lesson("b", ["y"])],
      forge: async () => ({ applied: true, registeredName: "nope" })
    });
    expect(report.candidates).toEqual([]);
    expect(report.forged).toEqual([]);
  });

  it("respects the per-cycle forge budget (anti-runaway)", async () => {
    const lessons = [
      ...Array.from({ length: 4 }, () => lesson("k1", ["a"])),
      ...Array.from({ length: 4 }, () => lesson("k2", ["b"])),
      ...Array.from({ length: 4 }, () => lesson("k3", ["c"]))
    ];
    let forgeCount = 0;
    const report = await runPerAgentRsiCycle("agent-1", {
      recallLessons: () => lessons,
      forge: async (c): Promise<ForgeAttemptResult> => { forgeCount += 1; return { applied: true, registeredName: `t_${c.key}` }; },
      maxForgePerCycle: 2
    });
    expect(report.candidates.length).toBe(3); // all three are candidates
    expect(forgeCount).toBe(2); // but only 2 forged this cycle
  });
});
