import { expect, it } from "vitest";
import * as evaluation from "./index.js";
import {
  DIRECT_ANSWERER_PROMPT_EVIDENCE,
  DIRECT_ANSWERER_PROMPT_GROUNDED,
  SUPPORTED_INFERENCE_ANSWERER_PROMPT
} from "./answer-format.js";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

type Arm = { readonly groundedAdviceArm?: boolean };
type Adapter = (...args: [...Parameters<typeof answerQuestion>, arm?: Arm]) => ReturnType<typeof answerQuestion>;
// At RED the export is absent: exercise the actual baseline rather than failing module collection.
const adapt: Adapter = Reflect.get(evaluation, "answerQuestionWithGroundedAdvice") ?? answerQuestion;
const on: Arm = { groundedAdviceArm: true };
const advice: MemoryEvalQuestion = {
  id: "q", text: "What kind of coffee should I try?", referenceDate: "2024-04-10",
  questionType: "preference", goldAnswer: "dark roast", evidenceIds: ["a"]
};
const preference: MemoryEvalCorpusItem = {
  id: "a", speaker: "user", text: "I prefer dark roast coffee.", timestamp: "2024-02-20", sessionId: "s"
};
const other: MemoryEvalCorpusItem = {
  id: "b", speaker: "user", text: "I bought a kettle.", timestamp: "2024-01-01", sessionId: "s"
};
const page = [preference, other];
const ranking = ["a", "b"];
const normal: AnswerContextOptions = { contextK: 2, referenceDate: "1999-01-01" };

type Call = (model: JudgeModel) => ReturnType<typeof answerQuestion>;
async function capture(call: Call, replies: readonly string[] = ["Answer: Captured."], events?: string[]) {
  const requests: Parameters<JudgeModel["complete"]>[0][] = [];
  const attempt = await call({
    id: "capture",
    async complete(input) {
      events?.push("complete");
      const reply = replies[requests.length];
      requests.push(input);
      if (reply === undefined) throw new Error("Unexpected extra reader call");
      return reply;
    }
  });
  return { requests, attempt };
}

async function unchanged(
  question: MemoryEvalQuestion, ids: readonly string[], corpus: readonly MemoryEvalCorpusItem[],
  options: AnswerContextOptions, arm?: Arm, replies?: readonly string[]
) {
  const control = await capture(model => answerQuestion(model, question, ids, corpus, options), replies);
  const actual = await capture(model => adapt(model, question, ids, corpus, options, arm), replies);
  expect(control.requests).toHaveLength(replies?.length ?? 1);
  expect(actual.requests).toStrictEqual(control.requests);
  expect(JSON.stringify(actual.attempt)).toBe(JSON.stringify(control.attempt));
  return control;
}

async function routed(question: MemoryEvalQuestion, options: AnswerContextOptions, arm: Arm, corpus = page) {
  const before = Object.getOwnPropertyDescriptors(options);
  const control = await capture(model => answerQuestion(model, question, ranking, corpus, options));
  const actual = await capture(model => adapt(model, question, ranking, corpus, options, arm));
  const prefix = options.answerFromRecalledEvidence ? DIRECT_ANSWERER_PROMPT_EVIDENCE : DIRECT_ANSWERER_PROMPT_GROUNDED;
  expect(control.requests).toHaveLength(1);
  const first = control.requests[0]!;
  expect(first.prompt.startsWith(prefix + "\n")).toBe(true);
  expect(first.prompt).toContain(`Today's date for this question is ${advice.referenceDate}.`);
  expect(control.attempt.contextIds).toStrictEqual(["b", "a"]);
  expect(control.attempt.contextK).toBe(2);
  expect(control.attempt.evidenceGate).toBe(options.answerFromRecalledEvidence ? "evidence" : undefined);
  const prompt = SUPPORTED_INFERENCE_ANSWERER_PROMPT + first.prompt.slice(prefix.length);
  expect(actual.requests).toStrictEqual([{ ...first, prompt }]);
  expect(actual.attempt).toStrictEqual({ ...control.attempt, promptTokensEstimate: Math.ceil(prompt.length / 4) });
  expect(Object.getOwnPropertyDescriptors(options)).toStrictEqual(before);
}

it("uses an on-page user preference for new advice but not past-advice recall", async () => {
  for (const text of [
    "Which coffee did you recommend for me?", "Which coffee do I prefer?",
    "If I preferred dark roast, what kind of coffee should I try?", "Could you please remind me about coffee?"
  ]) await unchanged({ ...advice, text }, ranking, page, normal, on);
  for (const question of [advice, { ...advice, questionType: "recall", evidenceIds: [], goldAnswer: "unrelated", abstention: true }]) {
    await routed(question, normal, on);
    await routed(question, { ...normal, answerFromRecalledEvidence: true, planAnswerBudget: false }, on);
  }
});

it("requires the right speaker and topic inside the served window", async () => {
  const { speaker: _speaker, ...unsigned } = preference;
  for (const row of [
    { ...preference, speaker: "assistant" }, unsigned, Object.assign(Object.create({ speaker: "user" }), unsigned),
    { ...preference, get speaker(): string { throw new Error("speaker getter invoked"); } },
    ...[
      "I prefer Earl Grey tea. There was coffee in the shop.", "I bought coffee.",
      'Lee said, "I prefer dark roast coffee."', "If I had a grinder, I would prefer dark roast coffee.",
      "I do not prefer dark roast coffee.", "Lee prefers dark roast coffee.", "I prefer coffeecake."
    ].map(text => ({ ...preference, text }))
  ]) await unchanged(advice, ranking, [row, other], normal, on);
  await unchanged({ ...advice, text: "What kind of iced coffee should I try?" }, ranking, page, normal, on);
  await unchanged(advice, ranking, [preference, { ...other, text: "I prefer light roast coffee." }], normal, on);
  // The baseline's ID map is last-wins: this shadowed declaration was never served.
  await unchanged(advice, ranking, [preference, { ...other, id: preference.id }], normal, on);
  const empty = await unchanged(advice, ["missing"], page, normal, on);
  expect(empty.attempt.contextIds).toStrictEqual([]);
  const cutoff = await unchanged(advice, ["missing", "b", "a"], page, normal, on);
  expect(cutoff.attempt.contextIds).toStrictEqual(["b"]);

  // 'tea' is a concrete topic but too short for the answerer's weak subject cue.
  const rejected = await unchanged({ ...advice, text: "What kind of tea should I try?" }, ranking,
    [{ ...preference, text: "I prefer green tea." }], { ...normal, answerFromRecalledEvidence: true }, on);
  expect(rejected.attempt.evidenceGate).toBe("grounded-no-support");
  expect(rejected.requests[0]!.prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED + "\n")).toBe(true);
  await routed({ ...advice, text: "Which coffee would you recommend for me?" }, normal, on);
});

it("advice-object: coffee must be the object of the preference, not just its last word", async () => {
  await routed(advice, normal, on);
  for (const text of [
    "I prefer you skip coffee.", "I prefer books on coffee.",
    "I prefer we drink coffee.", "I prefer tea alongside coffee."
  ]) await unchanged(advice, ranking, [{ ...preference, text }, other], normal, on);
});

it("advice-conflict: a served retraction of the premise vetoes advice in either chronology", async () => {
  await routed(advice, normal, on, [preference, { ...other, text: "Actually, I don’t like Earl Grey anymore." }]);
  for (const text of ["Actually, I don’t like dark roast anymore.", "Dark roast is too bitter for me now."]) {
    for (const correctionFirst of [false, true]) {
      const correction = { ...other, text, timestamp: correctionFirst ? "2024-01-01" : "2024-03-01" };
      const control = await unchanged(advice, ranking, [preference, correction], normal, on);
      expect(control.attempt.contextIds).toStrictEqual(correctionFirst ? ["b", "a"] : ["a", "b"]);
    }
  }
});

it("advice-generic-topic: model and version alone do not identify a recommendation category", async () => {
  const question = (topic: string) => ({ ...advice, text: `Which ${topic} would you recommend for me?` });
  const corpus = (topic: string) => [{ ...preference, text: `I prefer the compact ${topic}.` }, other];
  await routed(question("camera model"), normal, on, corpus("camera model"));
  for (const topic of ["model", "version"]) await unchanged(question(topic), ranking, corpus(topic), normal, on);
});

it.each(["dark roasts", "dark-roast", "dark‑roast"])(
  "advice-conflict: a served ‘%s’ retraction vetoes the roast premise in either order", async shorthand => {
    for (const correctionFirst of [false, true]) {
      const correction = { ...other, text: `Actually, I don’t like ${shorthand} anymore.`,
        timestamp: correctionFirst ? "2024-01-01" : "2024-03-01" };
      const control = await unchanged(advice, ranking, [preference, correction], normal, on);
      expect(control.attempt.contextIds).toStrictEqual(correctionFirst ? ["b", "a"] : ["a", "b"]);
    }
  }
);

it("advice-generic-topic: a size without the thing being sized is not a category", async () => {
  await unchanged({ ...advice, text: "Which size would you recommend for me?" }, ranking,
    [{ ...preference, text: "I prefer the large size." }, other], normal, on);
});

it("advice-exact-topic-clause: running clubs can describe an activity rather than a club preference", async () => {
  await routed({ ...advice, text: "Which camera model would you recommend for me?" }, normal, on,
    [{ ...preference, text: "I prefer the camera model." }, other]);
  await unchanged({ ...advice, text: "Which running clubs would you recommend for me?" }, ranking,
    [{ ...preference, text: "I prefer running clubs." }, { ...other, text: "I mean organizing groups, not joining one." }], normal, on);
});

it("advice-object: hot dogs do not license a dog recommendation", async () => {
  await unchanged({ ...advice, text: "Which dogs would you recommend for me?" }, ranking,
    [{ ...preference, text: "I prefer hot dogs." }, other], normal, on);
});

it("advice-unrelated-qualifier: catching a cold does not retract a cold coffee preference", async () => {
  const coldCoffee = { ...preference, text: "I prefer cold coffee." };
  await unchanged(advice, ranking, [coldCoffee, { ...other, text: "Actually, I don’t like cold anymore." }], normal, on);
  await routed(advice, normal, on, [coldCoffee, { ...other, text: "I caught a cold last week." }]);
});

it.each(["I stopped drinking it cold.", "Cold drinks hurt my teeth. Room temperature, please."])(
  "advice-conflict-missing-correction-cue: %s vetoes cold coffee in either order", async text => {
    const coldCoffee = { ...preference, text: "I prefer cold coffee." };
    for (const correctionFirst of [false, true]) {
      const correction = { ...other, text, timestamp: correctionFirst ? "2024-01-01" : "2024-03-01" };
      const control = await unchanged(advice, ranking, [coldCoffee, correction], normal, on);
      expect(control.attempt.contextIds).toStrictEqual(correctionFirst ? ["b", "a"] : ["a", "b"]);
    }
  }
);

it("advice-roast-unrelated-compound: brewing malt isn't a roast correction", async () => {
  const malt = "I ordered dark-roast malt for brewing beer.";
  await routed(advice, normal, on, [preference, { ...other, text: malt }]);
  await unchanged(advice, ranking, [preference, { ...other, text: `${malt} I stopped drinking dark roasts.` }], normal, on);
});

it("advice-unrelated-qualifier-cross-clause: returning to work after a cold isn't a beverage stance", async () => {
  const coldCoffee = { ...preference, text: "I prefer cold coffee." };
  const illness = "I caught a cold last week; now I’m back at work.";
  await routed(advice, normal, on, [coldCoffee, { ...other, text: illness }]);
  await unchanged(advice, ranking, [coldCoffee, { ...other, text: `${illness} Cold drinks hurt my teeth.` }], normal, on);
});

it.each([
  ["dark roast", "I ordered dark-roast malt", "I’ve stopped drinking all roasted beverages"],
  ["cold", "I caught a cold last week", "I only drink hot beverages now"]
])("advice-mixed-turn: an unrelated %s clause does not clear a separate withdrawal", async (part, aside, withdrawal) => {
  const premise = { ...preference, text: `I prefer ${part} coffee.` };
  for (const text of [`${aside}. ${withdrawal}.`, `${withdrawal}. ${aside}.`]) {
    await unchanged(advice, ranking, [premise, { ...other, text }], normal, on);
  }
});

it("advice-unrelated-qualifier: a black coat purchase doesn't retract black coffee", async () => {
  await routed(advice, normal, on, [{ ...preference, text: "I prefer black coffee." }, { ...other, text: "I bought a black coat." }]);
});

it.each([
  ["dark roast", "I ordered dark-roast malt.", "I’ve stopped drinking all roasted beverages."],
  ["cold", "I caught a cold last week.", "I only drink hot beverages now."]
])("advice-conflict-split-withdrawal: %s withdrawal vetoes standalone or on a three-row page", async (part, aside, text) => {
  const premise = { ...preference, text: `I prefer ${part} coffee.` };
  const incidental = { ...other, timestamp: "2024-03-01", text: aside };
  const withdrawal = { ...other, id: "c", timestamp: "2024-04-01", text };
  for (const rows of [[withdrawal, premise, incidental], [withdrawal, premise]]) {
    const ranked = rows.map(row => row.id), options = { contextK: rows.length };
    const control = await unchanged(advice, ranked, rows, options, on);
    expect(control.attempt.contextIds).toEqual(rows.length === 3 ? ["a", "b", "c"] : ["a", "c"]);
  }
  // Both rows are served, but a positive premise plus the aside alone is sufficient.
  const positive = await capture(model => adapt(model, advice, ranking, [premise, incidental], normal, on));
  expect(positive.attempt.contextIds).toEqual(["a", "b"]);
  expect(positive.requests[0]!.prompt.startsWith(SUPPORTED_INFERENCE_ANSWERER_PROMPT + "\n")).toBe(true);
});

it.each(["not", "no longer", "don’t", "doesn't", "never", "anymore", "quit", "actually", "instead", "changed my mind", "hate", "dislike"])(
  "advice-later-withdrawal: ‘%s’ after the first premise vetoes even unrelated text", async cue => {
    // The final preference repeats, rather than erases, the first on-page premise.
    const rows = [{ ...preference, id: "repeat", timestamp: "2024-04-01" },
      { ...other, text: `My note about something else: ${cue}.`, timestamp: "2024-03-01" }, preference];
    const control = await unchanged(advice, rows.map(row => row.id), rows, { contextK: 3 }, on);
    expect(control.attempt.contextIds).toEqual(["a", "b", "repeat"]);
  }
);

it("advice-later-withdrawal: only served user rows can withdraw an unqualified premise", async () => {
  const unqualified = { ...preference, text: "I prefer coffee." };
  const later = { ...other, text: "I changed my mind.", timestamp: "2024-03-01" };
  const control = await unchanged(advice, ranking, [unqualified, later], normal, on);
  expect(control.attempt.contextIds).toEqual(["a", "b"]);
  for (const [row, contextK] of [[{ ...later, speaker: "assistant" }, 2], [later, 1]] as const) {
    const actual = await capture(model => adapt(model, advice, ranking, [unqualified, row], { contextK }, on));
    expect(actual.attempt.contextIds).toEqual(contextK === 2 ? ["a", "b"] : ["a"]);
    expect(actual.requests[0]!.prompt.startsWith(SUPPORTED_INFERENCE_ANSWERER_PROMPT + "\n")).toBe(true);
  }
});

it("routes only own true and leaves explicit instructions and OFF outputs untouched", async () => {
  for (const arm of [undefined, {}, { groundedAdviceArm: false }, Object.create(on),
    { get groundedAdviceArm(): boolean { throw new Error("arm getter invoked"); } }]) {
    await unchanged(advice, ranking, page, normal, arm);
  }
  await unchanged(advice, ranking, page, { ...normal, instruction: "Use the caller's exact instruction." }, on);
  await unchanged(advice, ranking, new Proxy(page, {}), normal, on);
  const customRanking = Object.setPrototypeOf([...ranking], Object.create(Array.prototype));
  await unchanged(advice, customRanking, page, normal, on);

  // The baseline reads this own option once during forwarding, then again on the original
  // receiver after completion. A preview, a cached spread, or a changed receiver is observable.
  async function withGetter(adapter: boolean, arm?: Arm) {
    const events: string[] = [];
    let reads = 0;
    const options: AnswerContextOptions = {
      contextK: 2,
      get typedResolutionBeforeRefusal() {
        events.push(this === options ? "read original" : "read clone");
        return ++reads === 1;
      }
    };
    const run = await capture(model => adapter ? adapt(model, advice, ranking, page, options, arm)
      : answerQuestion(model, advice, ranking, page, options), undefined, events);
    return { requests: run.requests, attempt: JSON.stringify(run.attempt), events };
  }
  const control = await withGetter(false);
  expect(control.events).toStrictEqual(["read original", "complete", "read original"]);
  expect(await withGetter(true)).toStrictEqual(control);
  expect(await withGetter(true, on)).toStrictEqual(control);

  const recheck = await unchanged(advice, ranking, page, { ...normal, citedRecheck: true, typedResolutionBeforeRefusal: false },
    on, ["no information available", "NONE"]);
  expect(recheck.attempt.citedRecheck).toStrictEqual({ converted: false, quotes: [], kept: "none" });
  const hidden = Object.defineProperty({}, "groundedAdviceArm", { value: true });
  await routed(advice, normal, hidden);
  await routed(advice, normal, on);
});
