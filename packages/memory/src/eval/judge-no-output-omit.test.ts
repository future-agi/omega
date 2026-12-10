import { describe, expect, it, vi } from "vitest";
import { JudgeNoOutputError, runJudge, type JudgeDefinition, type JudgeModel, type JudgeRequest } from "./judge.js";
import { runJudgeValidation } from "./judge-validation.js";
import { LOCOMO_JSCORE_JUDGE, LONGMEMEVAL_OFFICIAL_JUDGE, parseJScoreVerdict, parseYesNoVerdict } from "./judge-prompts.js";
import type { JudgeValidationCase } from "./judge-validation-cases.js";

// P9 r5, P9-LR-03: runJudge keeps ONE run-major dispatch over the whole batch. The default still rejects on a blank
// reply (research T0REASON-003); onNoOutput "omit" excludes a silent question and reports it without
// changing the order or count of any other call. Constructed fixtures only; no model, relay or network.
const request = (id: string): JudgeRequest => ({
  questionId: id, questionType: "single-hop", question: "Where?", goldAnswer: "garden", response: `answer-${id}`
});
const ids = ["q0", "q1", "q2"];
const judge: JudgeDefinition = {
  provenance: LONGMEMEVAL_OFFICIAL_JUDGE("fixture", 0, 1), buildPrompt: (r) => r.questionId, parse: parseYesNoVerdict
};

describe("runJudge onNoOutput", () => {
  it("keeps the default: a blank reply rejects the batch and the result carries no missing list", async () => {
    await expect(runJudge({ id: "fixture", complete: async () => "" }, judge, [request("q0")], { runs: 1, concurrency: 1 }))
      .rejects.toMatchObject({ code: "OMEGA_JUDGE_NO_OUTPUT", questionId: "q0", run: 0 });
    const ok = await runJudge({ id: "fixture", complete: async () => "yes" }, judge, [request("q0")], { runs: 1, concurrency: 1 });
    expect(Object.keys(ok).sort()).toEqual(["graded", "provenance"]);
  });

  it.each([1, 2, 3])("issues the calls whole-batch and run-major in both modes (concurrency %s)", async (concurrency) => {
    const expected = [...ids, ...ids];
    for (const omit of [false, true]) {
      const seen: string[] = [];
      const model: JudgeModel = { id: "fixture", complete: async ({ prompt }) => { seen.push(prompt); return "yes"; } };
      if (omit) await runJudge(model, judge, ids.map(request), { runs: 2, concurrency, onNoOutput: "omit" });
      else await runJudge(model, judge, ids.map(request), { runs: 2, concurrency });
      expect(seen).toEqual(expected);
    }
  });

  it("omit with no blank reply returns the default result plus an empty missing list", async () => {
    const model: JudgeModel = { id: "fixture", complete: async () => "yes" };
    const base = await runJudge(model, judge, ids.map(request), { runs: 2, concurrency: 2 });
    const omitted = await runJudge(model, judge, ids.map(request), { runs: 2, concurrency: 2, onNoOutput: "omit" });
    expect(omitted.graded).toEqual(base.graded);
    expect(omitted.provenance).toEqual(base.provenance);
    expect(omitted.missing).toEqual([]);
  });

  it("omit leaves a silent question out, reports it, and skips only that question's undispatched repeats", async () => {
    const calls = new Map<string, number>();
    const parse = vi.fn(parseYesNoVerdict);
    const model: JudgeModel = { id: "fixture", complete: async ({ prompt }) => {
      const n = (calls.get(prompt) ?? 0) + 1;
      calls.set(prompt, n);
      return prompt === "q1" && n === 2 ? " \n\t" : "yes";
    } };
    const out = await runJudge(model, { ...judge, parse }, ids.map(request), { runs: 3, concurrency: 1, onNoOutput: "omit" });
    expect(out.missing).toEqual([{ questionId: "q1", run: 1 }]);
    expect(out.graded.map((row) => row.questionId).sort()).toEqual(["q0", "q2"]);
    expect(out.graded.every((row) => row.score === 1)).toBe(true);
    expect([...calls]).toEqual([["q0", 3], ["q1", 2], ["q2", 3]]);
    // The blank is never parsed, and q1's earlier valid repeat does not leave a score behind.
    expect(parse).toHaveBeenCalledTimes(7);
    expect(parse.mock.calls.every(([raw]) => raw.trim() !== "")).toBe(true);
  });

  it("omit treats a nonstring reply and a provider-thrown JudgeNoOutputError as silence", async () => {
    const model: JudgeModel = { id: "fixture", complete: async ({ prompt }): Promise<string> => {
      if (prompt === "q0") return undefined as unknown as string;
      if (prompt === "q1") throw new JudgeNoOutputError("q1", 0);
      return "no";
    } };
    const out = await runJudge(model, judge, ids.map(request), { runs: 2, concurrency: 1, onNoOutput: "omit" });
    expect(out.missing).toEqual([{ questionId: "q0", run: 0 }, { questionId: "q1", run: 0 }]);
    expect(out.graded.map((row) => row.questionId)).toEqual(["q2"]);
    expect(out.graded[0]?.score).toBe(0);
  });

  it("omit still rejects an unrelated failure unchanged", async () => {
    const error = new TypeError("fixture transport");
    await expect(runJudge({ id: "fixture", complete: async () => { throw error; } }, judge, [request("q0")],
      { runs: 1, concurrency: 1, onNoOutput: "omit" })).rejects.toBe(error);
  });
});

const cases: readonly JudgeValidationCase[] = Array.from({ length: 12 }, (_, i) => ({
  id: `r5-${i}`, questionType: "single-hop", question: `Question ${i}?`, goldAnswer: "cedar trail",
  response: i < 6 ? "woodland path" : "cedar trail denied", label: i < 6 ? "CORRECT" : "WRONG",
  rubricClause: "fixture", why: "constructed fixture", origin: "constructed", source: "r5-fixture"
}));
const definition: JudgeDefinition = {
  provenance: LOCOMO_JSCORE_JUDGE("fixture", 0, 3), buildPrompt: (r) => r.questionId, parse: parseJScoreVerdict
};
const rawFor = (id: string) => JSON.stringify({ label: cases.find((row) => row.id === id)?.label ?? "CORRECT" });

describe("runJudgeValidation dispatch order", () => {
  it.each([1, 2, 4])("calibration issues one whole-batch run-major schedule (concurrency %s)", async (concurrency) => {
    const seen: string[] = [];
    const result = await runJudgeValidation({ id: "fixture", complete: async ({ prompt }) => { seen.push(prompt); return rawFor(prompt); } },
      definition, { runs: 3, concurrency, cases, ambiguityCases: [] });
    const order = cases.map((row) => row.id);
    expect(seen).toEqual([...order, ...order, ...order]);
    expect(result).toMatchObject({ status: "CONCLUSIVE", cases: 12, invalidVotes: 0, invalidCases: 0, accuracy: 1 });
  });

  it("a silent question is dropped from the later schedule while every other call keeps its place", async () => {
    const seen: string[] = [];
    const counts = new Map<string, number>();
    const result = await runJudgeValidation({ id: "fixture", complete: async ({ prompt }) => {
      seen.push(prompt);
      const n = (counts.get(prompt) ?? 0) + 1;
      counts.set(prompt, n);
      return prompt === "r5-3" && n === 2 ? "" : rawFor(prompt);
    } }, definition, { runs: 3, concurrency: 1, cases, ambiguityCases: [] });
    const order = cases.map((row) => row.id);
    const withoutSilent = order.filter((id) => id !== "r5-3");
    expect(seen).toEqual([...order, ...order, ...withoutSilent]);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 1, invalidVotes: 1, validCases: 11 });
  });
});
