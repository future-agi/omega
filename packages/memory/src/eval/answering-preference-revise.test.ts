import { describe, expect, it } from "vitest";
import { answerQuestion, answerQuestionWithSourcePassages, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const noisy: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "I hate noisy rooms when I travel", sessionId: "s1", timestamp: "2026-01-10" },
  { id: "m2", text: "The conference ends on Friday", sessionId: "s2", timestamp: "2026-02-10" }
];
const quietPref: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "I prefer quiet rooms away from the elevator", sessionId: "s1", timestamp: "2026-01-10" },
  { id: "m2", text: "The conference ends on Friday", sessionId: "s2", timestamp: "2026-02-10" }
];
const noPreference: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "The conference ends on Friday", sessionId: "s1", timestamp: "2026-01-10" },
  { id: "m2", text: "My flight lands at nine", sessionId: "s2", timestamp: "2026-02-10" }
];
const ranked = ["m1", "m2"];
const asks: MemoryEvalQuestion = { id: "q1", text: "Can you recommend a hotel for my trip?", goldAnswer: "x", questionType: "single-session-preference", evidenceIds: ["m1"] };
const plain: MemoryEvalQuestion = { id: "q2", text: "When does the conference end?", goldAnswer: "x", questionType: "single-session-user", evidenceIds: ["m2"] };
const base = { contextK: 10 } as AnswerContextOptions;
const on = { contextK: 10, preferenceRevise: true } as AnswerContextOptions;

const GENERIC = "Try the Grand Plaza, the Harbor Inn or the City Suites.";
const scripted = (replies: string[], prompts: string[]): JudgeModel => ({
  id: "scripted",
  complete: async ({ prompt }) => { prompts.push(prompt); return replies[Math.min(prompts.length - 1, replies.length - 1)]!; }
});
const rec = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

describe("eval preferenceRevise", () => {
  it("(a) a generic answer that uses no stated preference gets exactly one revise call and the revised answer", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC, "The Harbor Inn has quiet rooms."], prompts), asks, ranked, noisy, on);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(`Your earlier answer: ${GENERIC}`);
    expect(prompts[1]).toContain("These stated preferences were not used: ");
    expect(prompts[1]).toContain("I hate noisy rooms when I travel");
    expect(attempt.answer).toBe("The Harbor Inn has quiet rooms.");
    expect(rec(attempt)["preferenceRevise"]).toMatchObject({ revised: true, lines: 1 });
  });

  it("(a2) the revise prompt shows the first answer and ends with the same cue as the first prompt", async () => {
    const prompts: string[] = [];
    await answerQuestion(scripted([GENERIC, "The Harbor Inn has quiet rooms."], prompts), asks, ranked, noisy, on);
    const cue = (prompt: string) => prompt.slice(prompt.lastIndexOf("\n\nQuestion: "));
    expect(cue(prompts[1]!)).toBe(cue(prompts[0]!));
    expect(prompts[1]!.indexOf("Your earlier answer:")).toBeLessThan(prompts[1]!.lastIndexOf("\n\nQuestion: "));
    expect(prompts[1]).toContain("repeat your earlier answer unchanged");
  });

  it("(b2) with reasonBeforeAnswer the revise reply's final Answer line is the answer", async () => {
    const prompts: string[] = [];
    const reasoned = { ...on, reasonBeforeAnswer: true } as AnswerContextOptions;
    const attempt = await answerQuestion(scripted([`Thinking about it.\nAnswer: ${GENERIC}`, "The earlier list ignored quiet rooms.\nAnswer: The Harbor Inn has quiet rooms."], prompts), asks, ranked, noisy, reasoned);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.endsWith("Reasoning:")).toBe(true);
    expect(attempt.answer).toBe("The Harbor Inn has quiet rooms.");
  });

  it.each([
    ["none apply", "None of these preferences apply to choosing a hotel.", "declined"],
    ["an abstention", "No information available.", "abstained"],
    ["empty", "   ", "abstained"]
  ])("(c) a revise reply that is %s keeps the first answer, revised false, with kept set", async (_name, reply, kept) => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC, reply], prompts), asks, ranked, noisy, on);
    expect(prompts).toHaveLength(2);
    expect(attempt.answer).toBe(GENERIC);
    expect(rec(attempt)["preferenceRevise"]).toMatchObject({ revised: false, lines: 1, kept });
  });

  it("(d) one shared content word is enough for a one-word preference: no extra call", async () => {
    const prompts: string[] = [];
    const sushi: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I love sushi.", sessionId: "s1", timestamp: "2026-01-10" }, noisy[1]!];
    const dinner: MemoryEvalQuestion = { ...asks, text: "Can you recommend a restaurant for dinner?" };
    await answerQuestion(scripted(["Sushi Zen, since you love sushi."], prompts), dinner, ranked, sushi, on);
    expect(prompts).toHaveLength(1);
  });

  it("(d2) a plural or inflected word counts as the same word", async () => {
    const prompts: string[] = [];
    const rooms: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I prefer quiet rooms near the elevator", sessionId: "s1", timestamp: "2026-01-10" }, noisy[1]!];
    await answerQuestion(scripted(["The Harbor Inn has a quiet room near the elevators."], prompts), asks, ranked, rooms, on);
    expect(prompts).toHaveLength(1);
  });

  it("(e) a habit clause with no object of liking is not a preference: no extra call", async () => {
    const prompts: string[] = [];
    const habit: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I always forget my keys.", sessionId: "s1", timestamp: "2026-01-10" }, { id: "m2", text: "I usually walk to work.", sessionId: "s2", timestamp: "2026-02-10" }];
    const attempt = await answerQuestion(scripted([GENERIC], prompts), asks, ranked, habit, on);
    expect(prompts).toHaveLength(1);
    expect(Object.hasOwn(attempt, "preferenceRevise")).toBe(false);
  });

  it("(f) with citedRecheck and escalateBeforeRefuse on, revise adds at most one call", async () => {
    const prompts: string[] = [];
    const all = { ...on, citedRecheck: true, escalateBeforeRefuse: true } as AnswerContextOptions;
    await answerQuestion(scripted([GENERIC, "No information available."], prompts), asks, ranked, noisy, all);
    expect(prompts).toHaveLength(2);
  });

  it("(g) the question text is read once: a getter that changes after its first read still gates the revise", async () => {
    const prompts: string[] = [];
    let reads = 0;
    const stateful = Object.defineProperty({ ...asks }, "text", { enumerable: true, get: () => { reads += 1; return reads === 1 ? asks.text : plain.text; } }) as MemoryEvalQuestion;
    await answerQuestion(scripted([GENERIC, "The Harbor Inn has quiet rooms."], prompts), stateful, ranked, noisy, on);
    expect(prompts).toHaveLength(2);
  });

  it("(h) the record carries the revise prompt's own token estimate when the revise call ran", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC, "The Harbor Inn has quiet rooms."], prompts), asks, ranked, noisy, on);
    expect(rec(rec(attempt)["preferenceRevise"])["promptTokensEstimate"]).toBe(Math.ceil(prompts[1]!.length / 4));
    expect(attempt.promptTokensEstimate).toBe(Math.ceil(prompts[0]!.length / 4));
  });

  it("(b) an answer that uses a stated preference makes no extra call", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted(["The Harbor Inn has quiet rooms far from the elevator."], prompts), asks, ranked, quietPref, on);
    expect(prompts).toHaveLength(1);
    expect(attempt.answer).toBe("The Harbor Inn has quiet rooms far from the elevator.");
    expect(rec(attempt)["preferenceRevise"]).toEqual({ revised: false, lines: 1 });
  });

  it("(c) no preference line in the pack: no record key, no extra call", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC], prompts), asks, ranked, noPreference, on);
    expect(prompts).toHaveLength(1);
    expect(Object.hasOwn(attempt, "preferenceRevise")).toBe(false);
  });

  it("(d) a question that does not ask for a recommendation is inert", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted(["Friday."], prompts), plain, ranked, noisy, on);
    expect(prompts).toHaveLength(1);
    expect(Object.hasOwn(attempt, "preferenceRevise")).toBe(false);
  });

  it("(e) an abstention answer is inert", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted(["No information available."], prompts), asks, ranked, noisy, on);
    expect(prompts).toHaveLength(1);
    expect(Object.hasOwn(attempt, "preferenceRevise")).toBe(false);
  });

  const shapes: ReadonlyArray<readonly [string, () => AnswerContextOptions]> = [
    ["absent", () => ({ ...base })],
    ["own false", () => ({ ...base, preferenceRevise: false } as AnswerContextOptions)],
    ["own string \"true\"", () => ({ ...base, preferenceRevise: "true" } as unknown as AnswerContextOptions)],
    ["inherited true", () => Object.assign(Object.create({ preferenceRevise: true }) as object, base) as AnswerContextOptions],
    ["accessor", () => Object.defineProperty({ ...base }, "preferenceRevise", { enumerable: true, get: () => { throw new Error("getter ran"); } }) as AnswerContextOptions]
  ];
  for (const [name, make] of shapes) {
    it(`(f) OFF ${name}: byte-identical prompts and record, getter never runs`, async () => {
      const offPrompts: string[] = [];
      const variantPrompts: string[] = [];
      const off = await answerQuestion(scripted([GENERIC], offPrompts), asks, ranked, noisy, base);
      const variant = await answerQuestion(scripted([GENERIC], variantPrompts), asks, ranked, noisy, make());
      expect(variantPrompts).toHaveLength(1);
      expect(variantPrompts).toEqual(offPrompts);
      expect(variant).toEqual(off);
      expect(Object.hasOwn(variant, "preferenceRevise")).toBe(false);
    });
  }

  it("(i) a line with no content words does not hide another unused preference", async () => {
    const prompts: string[] = [];
    const mixed: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I love it. I prefer quiet seaside hotels.", sessionId: "s1", timestamp: "2026-01-10" }, noisy[1]!];
    await answerQuestion(scripted(["Try the Hilton downtown.", "The Seaview Inn is quiet and by the sea."], prompts), asks, ranked, mixed, on);
    expect(prompts).toHaveLength(2);
  });

  it("(j) a real recommendation that mentions 'none' and a word starting with appl is not a decline", async () => {
    const prompts: string[] = [];
    const reply = "None of the nearby places are noisy, so try the Applewood Inn for your quiet preference.";
    const attempt = await answerQuestion(scripted([GENERIC, reply], prompts), asks, ranked, noisy, on);
    expect(attempt.answer).toBe(reply);
    expect(rec(rec(attempt)["preferenceRevise"])["kept"]).toBeUndefined();
  });

  it("(k) cake and cakes are one word", async () => {
    const prompts: string[] = [];
    const cakes: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I love chocolate cakes and hiking.", sessionId: "s1", timestamp: "2026-01-10" }, noisy[1]!];
    await answerQuestion(scripted(["A chocolate cake and a hike."], prompts), asks, ranked, cakes, on);
    expect(prompts).toHaveLength(1);
  });

  it.each([
    "These preferences don't apply to choosing a hotel.",
    "That preference doesn't apply here.",
    "None of these apply to this request.",
    "These preferences do not apply to a hotel."
  ])("(l) the decline %j keeps the first answer, kept declined", async (reply) => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC, reply], prompts), asks, ranked, noisy, on);
    expect(prompts).toHaveLength(2);
    expect(attempt.answer).toBe(GENERIC);
    expect(attempt.preferenceRevise?.kept).toBe("declined");
  });

  it("(l2) a reply naming the Applewood Inn is not a decline", async () => {
    const prompts: string[] = [];
    const reply = "Try the Applewood Inn, which has quiet rooms.";
    const attempt = await answerQuestion(scripted([GENERIC, reply], prompts), asks, ranked, noisy, on);
    expect(attempt.answer).toBe(reply);
    expect(attempt.preferenceRevise?.kept).toBeUndefined();
  });

  it("(m) preference cue words are not content words: 'My favourite is sushi.' is used by 'Sushi Zen'", async () => {
    const prompts: string[] = [];
    const sushi: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "My favourite is sushi.", sessionId: "s1", timestamp: "2026-01-10" }, noisy[1]!];
    const dinner: MemoryEvalQuestion = { ...asks, text: "Can you recommend a restaurant for dinner?" };
    await answerQuestion(scripted(["Sushi Zen."], prompts), dinner, ranked, sushi, on);
    expect(prompts).toHaveLength(1);
  });

  it("(n) dress and dresses are one word", async () => {
    const prompts: string[] = [];
    const dresses: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I love dresses.", sessionId: "s1", timestamp: "2026-01-10" }, noisy[1]!];
    const shop: MemoryEvalQuestion = { ...asks, text: "Can you recommend something to wear to the party?" };
    await answerQuestion(scripted(["Wear a red dress."], prompts), shop, ranked, dresses, on);
    expect(prompts).toHaveLength(1);
  });

  it("(o) the record type carries kept and promptTokensEstimate (typed read)", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC, "No information available."], prompts), asks, ranked, noisy, on);
    const kept: "abstained" | "declined" | undefined = attempt.preferenceRevise?.kept;
    const estimate: number | undefined = attempt.preferenceRevise?.promptTokensEstimate;
    expect(kept).toBe("abstained");
    expect(estimate).toBe(Math.ceil(prompts[1]!.length / 4));
  });

  it("(p) a revise reply that repeats the first answer is not revised: first kept, kept \"repeated\"", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(scripted([GENERIC, `  ${GENERIC.toUpperCase()}\n`], prompts), asks, ranked, noisy, on);
    expect(prompts).toHaveLength(2);
    expect(attempt.answer).toBe(GENERIC);
    expect(rec(attempt)["preferenceRevise"]).toMatchObject({ revised: false, lines: 1, kept: "repeated" });
  });

  it("(q) an active packer whose budget the revise prompt exceeds: no second call, kept \"budget\"", async () => {
    const pack = (max: number) => ({ sourcePassagePack: true, anchors: [], admittedRaw: [], countTokens: (prompt: string) => prompt.length, maxPromptTokens: max });
    const probe: string[] = [];
    await answerQuestionWithSourcePassages(scripted([GENERIC], probe), asks, ranked, noisy, on, pack(100_000));
    const prompts: string[] = [];
    const attempt = await answerQuestionWithSourcePassages(scripted([GENERIC, "The Harbor Inn has quiet rooms."], prompts), asks, ranked, noisy, on, pack(probe[0]!.length + 5));
    expect(prompts).toHaveLength(1);
    expect(attempt.answer).toBe(GENERIC);
    expect(rec(attempt)["preferenceRevise"]).toMatchObject({ revised: false, lines: 1, kept: "budget" });
  });
});
