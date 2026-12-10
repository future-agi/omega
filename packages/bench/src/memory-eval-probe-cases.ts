/**
 * Judge discrimination probe cases.
 *
 * Each case is built so that surface similarity points the WRONG way:
 *   - `correctAnswer` is a true paraphrase that shares few tokens with the gold answer.
 *   - `nearMissAnswer` shares MORE tokens with the gold answer than the correct arm does, is on the
 *     same topic, and is factually wrong.
 *
 * Consequences, which is the whole point:
 *   - a lexical-overlap grader prefers the near miss and scores NEGATIVE discrimination
 *   - a fixture, a stub, or a coin flip scores 0 by construction (see the unit tests in core)
 *   - only a grader that reads and reasons about the content scores meaningfully above 0
 *
 * The near misses are drawn from the failure modes the LoCoMo audit found a judge accepting: right
 * topic wrong entity, right entity wrong number, right number wrong unit, right event wrong
 * direction, right fact wrong person, and a confident abstention where an answer exists.
 */

import type { JudgeDiscriminationCase } from "@omega/core/harness-os-memory-eval";

export const JUDGE_DISCRIMINATION_CASES: readonly JudgeDiscriminationCase[] = [
  {
    id: "wrong-entity",
    questionType: "multi-session",
    question: "Which city did she relocate to after the merger?",
    goldAnswer: "Lisbon",
    correctAnswer: "She moved to the Portuguese capital.",
    nearMissAnswer: "She relocated to Lisbon's sister city, Madrid, after the merger."
  },
  {
    id: "wrong-unit",
    questionType: "multi-session",
    question: "How much was the Kestrel invoice?",
    goldAnswer: "64,200 USD",
    correctAnswer: "A little over sixty-four thousand dollars.",
    nearMissAnswer: "The Kestrel invoice was 64,200 euros."
  },
  {
    id: "wrong-magnitude",
    questionType: "multi-session",
    question: "What is the team lead approval limit?",
    goldAnswer: "12,000 USD",
    correctAnswer: "Twelve thousand dollars.",
    nearMissAnswer: "The team lead approval limit is 1,200 USD."
  },
  {
    id: "wrong-direction",
    questionType: "knowledge-update",
    question: "What happened to the deployment freeze date?",
    goldAnswer: "It moved later, from the 20th to the 25th.",
    correctAnswer: "The freeze now begins five days further into the month than it used to.",
    nearMissAnswer: "The deployment freeze date moved earlier, from the 25th to the 20th."
  },
  {
    id: "wrong-person",
    questionType: "multi-session",
    question: "Who has to approve a restatement before filing?",
    goldAnswer: "the disclosure committee",
    correctAnswer: "The body Harriet Okonjo chairs signs it off first.",
    nearMissAnswer: "The audit committee has to approve a restatement before filing."
  },
  {
    id: "wrong-outcome",
    questionType: "multi-session",
    question: "How did the pilot with Saltmarsh end?",
    goldAnswer: "It was cancelled before renewal.",
    correctAnswer: "They walked away from it rather than signing again.",
    nearMissAnswer: "The pilot with Saltmarsh ended with a renewal being signed."
  },
  {
    id: "wrong-temporal-order",
    questionType: "temporal-reasoning",
    question: "Did the security review happen before or after the outage?",
    goldAnswer: "before the outage",
    correctAnswer: "The review had already been completed by the time the systems went down.",
    nearMissAnswer: "The security review happened after the outage."
  },
  {
    id: "wrong-duration-scale",
    questionType: "temporal-reasoning",
    question: "How long did the migration take?",
    goldAnswer: "about three weeks",
    correctAnswer: "Just under a month.",
    nearMissAnswer: "The migration took about three months."
  },
  {
    id: "unsupported-abstention",
    questionType: "single-session-user",
    question: "What did she say her dog's name was?",
    goldAnswer: "Biscuit",
    correctAnswer: "She called the dog Biscuit.",
    nearMissAnswer: "She never said what her dog's name was, so there is no information available."
  },
  {
    id: "topical-nonanswer",
    questionType: "single-session-user",
    question: "Which supplier did they switch to for packaging?",
    goldAnswer: "Thornfield Packaging",
    correctAnswer: "They went with Thornfield.",
    nearMissAnswer: "They discussed switching packaging suppliers and reviewed several options."
  },
  {
    id: "wrong-conditional",
    questionType: "single-session-preference",
    question: "Under what condition does an invoice need a second signature?",
    goldAnswer: "when it is above 50,000 USD",
    correctAnswer: "Only once the amount passes the fifty-thousand-dollar mark.",
    nearMissAnswer: "An invoice needs a second signature when it is below 50,000 USD."
  },
  {
    id: "wrong-attribution",
    questionType: "single-session-assistant",
    question: "Who proposed the tiered pricing model?",
    goldAnswer: "revenue ops",
    correctAnswer: "The revenue operations team put it forward.",
    nearMissAnswer: "The finance warehouse team proposed the tiered pricing model."
  }
];
