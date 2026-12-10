import { describe, expect, it } from "vitest";
import { answerQuestion, answerQuestionWithSourcePassages, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

function scripted(): JudgeModel & { readonly prompts: string[] } {
  const prompts: string[] = [];
  return { id: "scripted", prompts, complete: async ({ prompt }) => { prompts.push(prompt); return "Answer: 5"; } };
}

const items = ["guitar", "kayak", "tent", "lamp", "bicycle"];
const near = Array.from({ length: 4 }, (_, i): MemoryEvalCorpusItem => ({ id: `d${i}`, text: `I bought a guitar again, copy ${i}.`, sessionId: "s1" }));
const singles = items.map((item, i): MemoryEvalCorpusItem => ({ id: `u${i}`, text: `I bought a ${item}.`, sessionId: `s${i + 1}` }));
const corpus: readonly MemoryEvalCorpusItem[] = [...near, ...singles];
const ranked = [...near.map((n) => n.id), ...singles.slice(1).map((s) => s.id), "u0"];
const aggregate: MemoryEvalQuestion = { id: "q1", text: "How many items did I buy in total?", goldAnswer: "5", questionType: "multi-session", evidenceIds: singles.map((s) => s.id) };
const direct: MemoryEvalQuestion = { id: "q2", text: "What did I buy in the first session?", goldAnswer: "guitar", questionType: "single-session-user", evidenceIds: ["d0"] };
const off = { contextK: 5 } as AnswerContextOptions;
const on = { contextK: 5, sessionCoverage: true } as AnswerContextOptions;

describe("sessionCoverage: an aggregate window holds a record from every hit session", () => {
  it("swaps one record per missing session in for near-duplicates and shows all five items", async () => {
    const base = scripted();
    const baseResult = await answerQuestion(base, aggregate, ranked, corpus, off);
    expect(new Set(baseResult.contextIds.map((id) => corpus.find((c) => c.id === id)?.sessionId)).size).toBe(2);
    const model = scripted();
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.contextIds).toHaveLength(5);
    expect(new Set(result.contextIds.map((id) => corpus.find((c) => c.id === id)?.sessionId)).size).toBe(5);
    expect((result as { sessionCoverage?: unknown }).sessionCoverage).toEqual({ sessionsBefore: 2, sessionsAfter: 5, swapped: 3 });
    for (const item of items) expect(model.prompts[0]).toContain(`a ${item}`);
  });

  it("changes nothing when every session is already in the window", async () => {
    const spread = singles.concat(near);
    const order = spread.map((s) => s.id);
    const a = scripted();
    const b = scripted();
    await answerQuestion(a, aggregate, order, spread, off);
    const result = await answerQuestion(b, aggregate, order, spread, on);
    expect(b.prompts[0]).toBe(a.prompts[0]);
    expect((result as { sessionCoverage?: unknown }).sessionCoverage).toEqual({ sessionsBefore: 5, sessionsAfter: 5, swapped: 0 });
  });

  it("is inert for a question that is not an aggregate (control)", async () => {
    const a = scripted();
    const b = scripted();
    await answerQuestion(a, direct, ranked, corpus, off);
    const result = await answerQuestion(b, direct, ranked, corpus, on);
    expect(b.prompts[0]).toBe(a.prompts[0]);
    expect(Object.hasOwn(result, "sessionCoverage")).toBe(false);
  });

  it("never swaps out a record that has no session id (control)", async () => {
    const bare = near.map((n, i): MemoryEvalCorpusItem => ({ ...n, sessionId: i < 2 ? "" : "s1" }));
    const mixed = [...bare, ...singles];
    const result = await answerQuestion(scripted(), aggregate, ranked, mixed, on);
    expect(result.contextIds).toContain("d0");
    expect(result.contextIds).toContain("d1");
  });

  it("OFF, false, inherited and accessor values are byte-identical to OFF, and the getter never runs", async () => {
    const reference = scripted();
    await answerQuestion(reference, aggregate, ranked, corpus, off);
    let reads = 0;
    const variants: AnswerContextOptions[] = [
      { contextK: 5, sessionCoverage: false } as AnswerContextOptions,
      Object.create({ sessionCoverage: true }, { contextK: { value: 5, enumerable: true } }) as AnswerContextOptions,
      Object.defineProperty({ contextK: 5 }, "sessionCoverage", { enumerable: true, get: () => { reads += 1; return true; } }) as AnswerContextOptions
    ];
    for (const variant of variants) {
      const model = scripted();
      const result = await answerQuestion(model, aggregate, ranked, corpus, variant);
      expect(model.prompts).toEqual(reference.prompts);
      expect(Object.hasOwn(result, "sessionCoverage")).toBe(false);
    }
    expect(reads).toBe(0);
  });
});

// r2 (lens ACCEPT_WITH_NOTES, two P2s): the report describes the window actually served, and a swap never breaks a budget.
type Report = { sessionsBefore: number; sessionsAfter: number; swapped: number; skipped?: string };
const reportOf = (result: unknown): Report => (result as { sessionCoverage: Report }).sessionCoverage;
const sessionsIn = (ids: readonly string[], items: readonly MemoryEvalCorpusItem[]): number => new Set(ids.map((id) => items.find((item) => item.id === id)?.sessionId)).size;
// The recalled-evidence plan serves 30 records for an aggregate question; these questions' words are not in the records,
// so the evidence gate answers "grounded-no-support" and the window falls back to contextK.
const crowded = Array.from({ length: 34 }, (_, i): MemoryEvalCorpusItem => ({ id: `n${i}`, text: `I bought a guitar again, copy ${i}.`, sessionId: "s1" }));
const loners = ["kayak", "tent", "lamp"].map((item, i): MemoryEvalCorpusItem => ({ id: `v${i}`, text: `I bought a ${item}.`, sessionId: `t${i + 1}` }));
const bigCorpus = [...crowded, ...loners];
const bigRanked = [...crowded.map((c) => c.id), ...loners.map((l) => l.id)];

describe("sessionCoverage r2: the report matches the served window", () => {
  it("contextK below the plan budget: the report counts the served sessions, and no served id differs from OFF", async () => {
    const recalled = { contextK: 4, answerFromRecalledEvidence: true } as AnswerContextOptions;
    const base = await answerQuestion(scripted(), aggregate, bigRanked, bigCorpus, recalled);
    const result = await answerQuestion(scripted(), aggregate, bigRanked, bigCorpus, { ...recalled, sessionCoverage: true } as AnswerContextOptions);
    const report = reportOf(result);
    expect(report.sessionsAfter).toBe(sessionsIn(result.contextIds, bigCorpus));
    expect(report.sessionsBefore).toBe(sessionsIn(base.contextIds, bigCorpus));
    const differing = result.contextIds.filter((id) => !base.contextIds.includes(id)).length;
    expect(differing).toBeLessThanOrEqual(report.swapped);
    expect(report.skipped).toBe("gate");
    expect(result.contextIds).toEqual(base.contextIds);
  });

  it("contextK above the plan budget: no record of OFF's served window is lost", async () => {
    const recalled = { contextK: 40, answerFromRecalledEvidence: true } as AnswerContextOptions;
    const base = await answerQuestion(scripted(), aggregate, bigRanked, bigCorpus, recalled);
    const result = await answerQuestion(scripted(), aggregate, bigRanked, bigCorpus, { ...recalled, sessionCoverage: true } as AnswerContextOptions);
    for (const id of base.contextIds) expect(result.contextIds).toContain(id);
    expect(reportOf(result).sessionsAfter).toBe(sessionsIn(result.contextIds, bigCorpus));
    expect(reportOf(result).skipped).toBe("gate");
  });

  it("(control) a window the gate leaves alone still swaps and reports the served sessions", async () => {
    const result = await answerQuestion(scripted(), aggregate, ranked, corpus, on);
    expect(reportOf(result)).toEqual({ sessionsBefore: 2, sessionsAfter: 5, swapped: 3 });
    expect(reportOf(result).sessionsAfter).toBe(sessionsIn(result.contextIds, corpus));
  });
});

describe("sessionCoverage r2: a swap never breaks the source-passage budget", () => {
  const long = singles.map((s, i): MemoryEvalCorpusItem => i >= 2 ? { ...s, text: `${s.text} ${"w".repeat(400)}` } : s);
  const budgetFor = (question: MemoryEvalQuestion) => buildAnswerPrompt(question, ranked, [...near, ...long], off).prompt.length + 50;
  const packer = (maxPromptTokens: number) => ({ sourcePassagePack: true, anchors: [], admittedRaw: [], countTokens: (text: string) => text.length, maxPromptTokens });
  const model = { id: "scripted", complete: async () => "Answer: 5" } as unknown as JudgeModel;

  it("a swapped-in record that does not fit keeps the original ranking, with skipped budget", async () => {
    const all = [...near, ...long];
    const base = await answerQuestionWithSourcePassages(model, aggregate, ranked, all, off, packer(budgetFor(aggregate)) as never);
    const result = await answerQuestionWithSourcePassages(model, aggregate, ranked, all, on, packer(budgetFor(aggregate)) as never);
    expect(result.contextIds).toEqual(base.contextIds);
    expect(reportOf(result)).toMatchObject({ swapped: 0, skipped: "budget" });
    expect(reportOf(result).sessionsAfter).toBe(sessionsIn(result.contextIds, all));
  });

  it("(control) a swap that fits the budget is kept", async () => {
    const result = await answerQuestionWithSourcePassages(model, aggregate, ranked, corpus, on, packer(100_000) as never);
    expect(reportOf(result)).toEqual({ sessionsBefore: 2, sessionsAfter: 5, swapped: 3 });
  });
});

// r3 (lens CHANGES_REQUIRED): a swap never changes the served window size or the instruction, and contextK is read once.
describe("sessionCoverage r3: a swap never changes the served window or instruction", () => {
  // The original top 30 holds no subject word, so the evidence gate falls back to contextK (4) under the grounded
  // instruction. A record from ranks 30-59 names the "items", so swapping it in would open the gate (30, enumerate).
  const subject: MemoryEvalCorpusItem = { id: "w0", text: "I listed the items in my cart.", sessionId: "t9" };
  const gateCorpus = [...crowded, ...loners, subject];
  const gateRanked = [...crowded.map((c) => c.id), subject.id, ...loners.map((l) => l.id)];
  const recalled = { contextK: 4, answerFromRecalledEvidence: true } as AnswerContextOptions;

  it("(a) the swap that would open the gate is not served: OFF's 4 records under the grounded instruction, skipped gate", async () => {
    const offModel = scripted();
    const base = await answerQuestion(offModel, aggregate, gateRanked, gateCorpus, recalled);
    expect(base.contextIds).toHaveLength(4);
    expect((base as { evidenceGate?: string }).evidenceGate).toBe("grounded-no-support");
    const onModel = scripted();
    const result = await answerQuestion(onModel, aggregate, gateRanked, gateCorpus, { ...recalled, sessionCoverage: true } as AnswerContextOptions);
    expect(result.contextIds).toHaveLength(4);
    expect(result.contextIds).toEqual(base.contextIds);
    expect((result as { evidenceGate?: string }).evidenceGate).toBe("grounded-no-support");
    expect(onModel.prompts[0]).toBe(offModel.prompts[0]);
    expect(reportOf(result)).toMatchObject({ swapped: 0, skipped: "gate" });
  });

  it("(b) sessionsBefore counts the sessions in OFF's served window", async () => {
    const base = await answerQuestion(scripted(), aggregate, gateRanked, gateCorpus, recalled);
    const result = await answerQuestion(scripted(), aggregate, gateRanked, gateCorpus, { ...recalled, sessionCoverage: true } as AnswerContextOptions);
    expect(reportOf(result).sessionsBefore).toBe(sessionsIn(base.contextIds, gateCorpus));
    expect(reportOf(result).sessionsAfter).toBe(sessionsIn(result.contextIds, gateCorpus));
  });

  it("(c) an inherited contextK gives no false gate label", async () => {
    const inherited = Object.create({ contextK: 5 }, { sessionCoverage: { value: true, enumerable: true } }) as AnswerContextOptions;
    const result = await answerQuestion(scripted(), aggregate, ranked, corpus, inherited);
    expect(reportOf(result).skipped).toBeUndefined();
  });

  it("(d) an accessor contextK is read once", async () => {
    let reads = 0;
    const accessor = Object.defineProperty({ sessionCoverage: true }, "contextK", { enumerable: true, get: () => { reads += 1; return 5; } }) as AnswerContextOptions;
    const result = await answerQuestion(scripted(), aggregate, ranked, corpus, accessor);
    expect(reads).toBe(1);
    expect(reportOf(result)).toEqual({ sessionsBefore: 2, sessionsAfter: 5, swapped: 3 });
  });
});
