import { describe, expect, it } from "vitest";
import * as strategy from "./index.js";
import { memoryPreferenceIntentCue } from "./preference-intent.js";
import * as evalIndex from "../eval/index.js";

const LINE = "When asked for a recommendation, tailor it to the user's stated preferences in the recalled memories; "
  + "do not refuse only because no memory states the answer directly; say which preference you used.";

/** The pinned gate table: the existing preferenceIntent cue classifier, read through one question-only wrapper. */
const PINNED: ReadonlyArray<readonly [string, string | undefined]> = [
  ["Can you recommend some trails near the coast for hiking?", "recommend"],
  ["Any tips for improving my sleep?", "tips"],
  ["What should I cook for dinner tonight?", "what should I"],
  ["Could you suggest a good book to read?", "suggest"],
  ["Do you have any advice on learning piano?", "advice"],
  ["I'm looking for ideas for a birthday present.", "ideas"],
  ["Are there any good podcasts about history?", "any good"],
  ["Which laptop should I buy for travel?", "which ... should"],
  ["What shoes should I wear to the wedding?", "what should I"],
  ["Recommendations for a weekend getaway?", "recommend"],
  ["Can you suggest some recipes using my slow cooker?", "suggest"],
  ["Any advice for staying motivated at the gym?", "advice"],
  // Recall of advice already given is not a request for a new recommendation.
  ["What did my doctor suggest for my back pain?", undefined],
  ["What was your recommendation for the hotel?", undefined],
  ["Remind me what you suggested for dinner.", undefined],
  ["What did you recommend last time?", undefined],
  // Factual questions.
  ["What is the capital of France?", undefined],
  ["Where did I park my car on Tuesday?", undefined],
  ["How many books did I read in March?", undefined],
  ["What is my dog's name?", undefined],
  ["When did Caroline move to Berlin?", undefined],
  // Opaque ids and empty text.
  ["mem_8f3a91c2e7", undefined],
  ["a3f9c1d4-5b6e-4789-9abc-def012345678", undefined],
  ["7c1e9a4b2d", undefined],
  ["", undefined]
];

describe("memoryQuestionAsksRecommendation", () => {
  it("pins 25 questions", () => { expect(PINNED).toHaveLength(25); });

  for (const [question, cue] of PINNED) {
    it(`${cue === undefined ? "does not fire" : `fires on ${cue}`}: ${JSON.stringify(question)}`, () => {
      const gate = (strategy as Record<string, (q: string) => { fires: boolean; cue: string | undefined }>)["memoryQuestionAsksRecommendation"]!;
      expect(gate(question)).toEqual({ fires: cue !== undefined, cue });
    });
  }

  it("reuses the preferenceIntent cue classifier: same cue as memoryPreferenceIntentCue for every pinned question", () => {
    const gate = (strategy as Record<string, (q: string) => { fires: boolean; cue: string | undefined }>)["memoryQuestionAsksRecommendation"]!;
    for (const [question] of PINNED) expect(gate(question).cue).toBe(memoryPreferenceIntentCue(question));
  });

  it("is deterministic and tolerates non-string input", () => {
    const gate = (strategy as Record<string, (q: unknown) => { fires: boolean; cue: string | undefined }>)["memoryQuestionAsksRecommendation"]!;
    expect(gate(undefined)).toEqual({ fires: false, cue: undefined });
    expect(gate(42)).toEqual({ fires: false, cue: undefined });
    expect(gate("Can you recommend a cafe?")).toEqual(gate("Can you recommend a cafe?"));
  });

  it("is exported from @omega/memory/strategy and re-exported by the eval module, with the pinned line", () => {
    for (const module of [strategy, evalIndex] as Array<Record<string, unknown>>) {
      expect(module["memoryQuestionAsksRecommendation"]).toBe((strategy as Record<string, unknown>)["memoryQuestionAsksRecommendation"]);
      expect(module["PREFERENCE_CONTRACT_LINE"]).toBe(LINE);
    }
  });
});

/** Lens #6332 P2: a negated request does not fire; a negation elsewhere in the sentence does not suppress a real one. */
describe("memoryQuestionAsksRecommendation: negated cues", () => {
  const gate = () => (strategy as Record<string, (q: string) => { fires: boolean; cue: string | undefined }>)["memoryQuestionAsksRecommendation"]!;
  const NEGATED = [
    "Don't recommend anything, just tell me when I booked.",
    "Do not suggest options; what date was my flight?",
    "No advice please, when did I move?",
    "I don't need tips, how many books did I read?",
    "Without any recommendations, where did I stay in Rome?",
    "Never mind the suggestions, what was my sister's name?",
    "Stop recommending things and tell me my last order.",
    "Skip the advice; what time is my meeting?",
    "I'm not asking for ideas, just when I started the job.",
    "Don't give me suggestions; which hotel did I book?"
  ];
  const POSITIVE = [
    "I don't know where to eat; can you recommend a place?",
    "Not sure what to wear, any suggestions?",
    "No rush, but what should I cook tonight?",
    "I never tried sushi; would you recommend it?",
    "Can you suggest a gift? Nothing expensive."
  ];
  for (const question of NEGATED) {
    it(`negated, does not fire: ${JSON.stringify(question)}`, () => {
      expect(gate()(question)).toEqual({ fires: false, cue: undefined });
    });
  }
  for (const question of POSITIVE) {
    it(`negation elsewhere, still fires: ${JSON.stringify(question)}`, () => {
      expect(gate()(question).fires).toBe(true);
    });
  }

  const EXTENDED_POSITIVE = [
    "Can you help me choose a new camera lens?",
    "I'm looking for a good mystery novel for the weekend.",
    "What could I cook for a quick weeknight meal?",
    "Which jacket would you pick for rainy weather?"
  ];
  for (const question of EXTENDED_POSITIVE) {
    it(`extended recommendation phrasing fires: ${JSON.stringify(question)}`, () => {
      expect(gate()(question).fires).toBe(true);
    });
  }
});
