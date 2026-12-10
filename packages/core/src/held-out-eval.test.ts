import { describe, it, expect } from "vitest";
import { runHeldOutEval, type HeldOutTask, type SolveFn } from "./held-out-eval.js";
import { normalizedExactMatchScorer, type HeldOutSource } from "./held-out-answer-verifier.js";

interface QaTask extends HeldOutTask {
  readonly gold: string;
}

const tasks: QaTask[] = [
  { id: "t1", question: "Capital of France?", level: 1, gold: "Paris" },
  { id: "t2", question: "2+2?", level: 1, gold: "4" },
  { id: "t3", question: "Capital of Japan?", level: 2, gold: "Tokyo" },
];

const sourceOf = (t: QaTask): HeldOutSource => () => ({ kind: "answer", gold: t.gold });

describe("runHeldOutEval — framework held-out loop", () => {
  it("grades each task against the held-out reference and summarizes by level", async () => {
    const solve: SolveFn = (q) => {
      const answer = q.includes("France") ? "Paris" : q.includes("2+2") ? "5" : "Tokyo"; // t2 deliberately wrong
      return { answer, servedBy: "stub", confidence: 0.7 };
    };
    const sum = await runHeldOutEval<QaTask>({ tasks, solve, scorer: normalizedExactMatchScorer(), sourceOf });
    expect(sum.total).toBe(3);
    expect(sum.passed).toBe(2);
    expect(sum.passRate).toBeCloseTo(2 / 3);
    expect(sum.byLevel["1"]).toEqual({ total: 2, passed: 1 });
    expect(sum.byLevel["2"]).toEqual({ total: 1, passed: 1 });
    expect(sum.results.find((r) => r.id === "t1")?.servedBy).toBe("stub");
  });

  it("PRODUCER-INDEPENDENCE: the solver never receives the gold", async () => {
    const seen: unknown[] = [];
    const solve: SolveFn = (q, view) => {
      seen.push({ q, view });
      return { answer: "x" };
    };
    await runHeldOutEval<QaTask>({ tasks, solve, scorer: normalizedExactMatchScorer(), sourceOf });
    const blob = JSON.stringify(seen);
    expect(blob).not.toContain("Paris");
    expect(blob).not.toContain("Tokyo");
    expect(seen[0]).toMatchObject({ view: { id: "t1", level: 1 } });
    // the view shape carries no gold key at all
    expect(Object.keys((seen[0] as { view: object }).view).sort()).toEqual(["id", "level"]);
  });

  it("a solve that throws is a FAIL (fail-closed), not a skip", async () => {
    const solve: SolveFn = () => {
      throw new Error("model down");
    };
    const sum = await runHeldOutEval<QaTask>({ tasks: [tasks[0]!], solve, scorer: normalizedExactMatchScorer(), sourceOf });
    expect(sum.total).toBe(1);
    expect(sum.passed).toBe(0);
    expect(sum.results[0]?.error).toContain("model down");
    expect(sum.results[0]?.proven).toBe(false);
  });

  it("calibration canary: records mean self-confidence on passes vs fails", async () => {
    const solve: SolveFn = (q) => ({ answer: q.includes("France") ? "Paris" : "wrong", confidence: 0.8 });
    const sum = await runHeldOutEval<QaTask>({ tasks, solve, scorer: normalizedExactMatchScorer(), sourceOf });
    // same confidence whether right or wrong = an UNCALIBRATED signal; the canary surfaces it.
    expect(sum.calibration.meanConfidencePass).toBeCloseTo(0.8);
    expect(sum.calibration.meanConfidenceFail).toBeCloseTo(0.8);
    expect(sum.calibration.n).toBe(3);
  });
});
