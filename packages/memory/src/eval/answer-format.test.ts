/**
 * Tests for the answer-form module.
 *
 * Every case below is a VERBATIM string from the recorded 1527-question answering run, or a
 * near-neighbour of one constructed to pin the boundary the real string sits on. The detector that
 * found the truncation bug over-reported by 2.6x in its first form (it keyed on missing terminal
 * punctuation) and would have blamed the model for 222 answers that were complete, so both
 * directions are asserted here and not just the positive one.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  looksTruncated,
  stripAnswerWrapper,
  questionEchoCount,
  DIRECT_ANSWERER_PROMPT,
  DIRECT_ANSWERER_PROMPT_BARE,
  DIRECT_ANSWERER_PROMPT_GROUNDED,
  DIRECT_ANSWERER_PROMPT_STAMPED
} from "./answer-format.js";
import { PLAIN_ANSWERER_PROMPT } from "./answering.js";

describe("looksTruncated", () => {
  // Verbatim from the recorded run. Every one of these was returned with finishReason=MAX_TOKENS and
  // a thoughtsTokenCount of 241-246 out of a 256 budget, and every one was scored as a wrong answer.
  it.each([
    "John lost his job at the",
    "Maria and her church friends had a",
    "It's definitely been an",
    "John has done kickboxing and circuit training at the",
    "Maria's cousin had a tough time,",
    "John is dedicated, inspiring, persistent, determined,",
    "Maria has met and helped someone special, kids,",
    "Jon is offering dance classes, workshops, one-on-one mentoring, and training to dancers, and",
    "Melanie went to the beach once in 2023 and",
    "Melanie saw a sign posted on a",
    "Melanie's son got into an",
    "Melanie runs, reads, plays her violin, and",
    "Melanie and Caroline describe their journey through life together as",
    "Melanie runs to de-"
  ])("flags the cut-off answer %j", (answer) => {
    expect(looksTruncated(answer)).toBe(true);
  });

  // The three false positives the direct answerer produced on its first full pass, all with
  // `finishReason=STOP`. They are why prepositions and pronouns are not in the dangling list: a
  // dangling preposition is a particle as often as it is a cut. An arm keyed on this detector alone
  // aborted a 1527-question run on these three.
  it.each([
    "friends, family and people I looked up to",
    "pots, a cup with a dog face on it",
    "a cup with a dog face on it",
    "the one she looked up to",
    "something she is proud of",
    "the friends she went with"
  ])("does not flag the complete answer %j, which ends on a particle", (answer) => {
    expect(looksTruncated(answer)).toBe(false);
  });

  it("under-reports, and the miss is documented rather than hidden", () => {
    // These ARE truncations — verbatim, finishReason=MAX_TOKENS — and the detector misses them because
    // the only evidence is a trailing preposition, which the cases above show is not evidence. The
    // detector is a FLOOR on the truncation rate and the arms use `finishReason` as the exact signal.
    for (const missed of [
      "John took a road trip to",
      "Maria made a painting to remind her of a trip to",
      "John appreciated what we have and the need to",
      "Melanie and her kids painted a sunset with"
    ]) {
      expect(looksTruncated(missed)).toBe(false);
    }
  });

  // Also verbatim, and the whole reason a punctuation-only rule is wrong: 359 of 1527 recorded
  // answers have no terminal full stop and the great majority of them are complete sentences.
  it.each([
    "John joined a service-focused online group last week",
    "One of the biggest challenges John faced was self-doubt",
    "Melanie loved reading \"Charlotte's Web\" as a kid.",
    "Running",
    "Contemporary.",
    "no information available.",
    "Bach and Mozart",
    "December 2022",
    "Yes",
    "2",
    "Yes, Melanie made the black and white bowl in her class.",
    "She feels free and light."
  ])("does not flag the complete answer %j", (answer) => {
    expect(looksTruncated(answer)).toBe(false);
  });

  it("does not flag a one-word answer that happens to be a function word", () => {
    // A yes/no or quantity question can be answered with exactly these, and a single token cannot
    // dangle. Without this exemption the detector reports a correct abstention as an instrument fault.
    for (const answer of ["No", "no", "Both", "Some", "Any", "Not"]) {
      expect(looksTruncated(answer)).toBe(false);
    }
  });

  it("treats terminal punctuation as the model choosing to stop", () => {
    // "…and the" ends on a dangling determiner, but a full stop after it means the generation
    // completed and the sentence is the model's problem rather than the budget's.
    expect(looksTruncated("John lost his job at the")).toBe(true);
    expect(looksTruncated("John lost his job at the.")).toBe(false);
  });

  it("flags a trailing comma and a hyphenated cut", () => {
    expect(looksTruncated("Responsibility, compassion,")).toBe(true);
    expect(looksTruncated("John had a career-")).toBe(true);
  });

  it("is empty-safe", () => {
    expect(looksTruncated("")).toBe(false);
    expect(looksTruncated("   ")).toBe(false);
  });
});

describe("stripAnswerWrapper", () => {
  it("removes a preamble that carries no answer content", () => {
    expect(stripAnswerWrapper("Based on the memories, Maria donated her car.")).toBe(
      "Maria donated her car."
    );
    expect(stripAnswerWrapper("According to the context: Running")).toBe("Running");
    expect(stripAnswerWrapper("Answer: Contemporary")).toBe("Contemporary");
    expect(stripAnswerWrapper("The memories show that Melanie signed up for pottery.")).toBe(
      "Melanie signed up for pottery."
    );
  });

  it("unwraps quotes and emphasis that enclose the whole answer", () => {
    expect(stripAnswerWrapper('"Charlotte\'s Web"')).toBe("Charlotte's Web");
    expect(stripAnswerWrapper("**Running**")).toBe("Running");
    expect(stripAnswerWrapper("`Max`")).toBe("Max");
  });

  it("leaves an interior quote alone — it is content, not a wrapper", () => {
    const answer = 'Melanie loved reading "Charlotte\'s Web" as a kid.';
    expect(stripAnswerWrapper(answer)).toBe(answer);
  });

  it("does not delete a hedge or a trailing clause", () => {
    // A hedge is a claim about confidence; a trailing clause can be the answer. Both are content and
    // a formatter that removes them is changing what the answer asserts.
    const hedged = "It seems Maria went to the beach in December 2022.";
    expect(stripAnswerWrapper(hedged)).toBe(hedged);
    const clause = "John and Max had a camping trip last summer where they hiked and swam.";
    expect(stripAnswerWrapper(clause)).toBe(clause);
  });

  it("does not eat a real answer that begins with a wrapper word", () => {
    // "Based" and "From" open real answers; the separator requirement is what keeps them.
    expect(stripAnswerWrapper("Based in Sweden")).toBe("Based in Sweden");
    expect(stripAnswerWrapper("From her grandmother")).toBe("From her grandmother");
  });

  it("is idempotent", () => {
    const once = stripAnswerWrapper('Answer: "Running"');
    expect(once).toBe("Running");
    expect(stripAnswerWrapper(once)).toBe(once);
  });
});

describe("questionEchoCount", () => {
  it("counts the question tokens an answer hands back", () => {
    // The recorded failure this module was written for: gold `Contemporary`, and every token before it
    // is the question read back to the asker.
    const result = questionEchoCount(
      "Jon's favorite style of dance is contemporary.",
      "What is Jon's favorite style of dance?",
      "Contemporary"
    );
    expect(result.echo).toBe(6);
    expect(result.answerTokens).toBe(7);
  });

  it("does not count a token shared by the question and the correct answer", () => {
    // "sweden" is in neither the question nor... it is in the answer only, so echo is 0 and the
    // measurement does not punish an answer for using the question's own vocabulary correctly.
    const result = questionEchoCount("Sweden", "What country is Caroline's grandma from?", "Sweden");
    expect(result.echo).toBe(0);
    const overlapping = questionEchoCount(
      "Marley flooring",
      "What kind of flooring is Jon looking for in his dance studio?",
      "Marley flooring"
    );
    expect(overlapping.echo).toBe(0);
  });

  it("scores a bare correct answer at zero echo", () => {
    expect(questionEchoCount("Running", "What are the new shoes used for?", "Running").echo).toBe(0);
    expect(questionEchoCount("A trophy", "What did Gina receive from a dance contest?", "a trophy").echo).toBe(0);
  });

  it("counts extra content that is not question echo as neither echo nor gold", () => {
    const result = questionEchoCount(
      "John and Max had a camping trip last summer where they hiked and swam",
      "What activity did John and Max enjoy together last summer?",
      "Camping"
    );
    // "john", "max", "last", "summer" are echo; "trip", "where", "they", "hiked", "swam" are not.
    expect(result.echo).toBe(6);
    expect(result.answerTokens).toBe(14);
  });

  it("is empty-safe", () => {
    expect(questionEchoCount("", "q", "g")).toEqual({ echo: 0, answerTokens: 0 });
  });
});

describe("the direct answerer instructions", () => {
  const candidates = {
    bare: DIRECT_ANSWERER_PROMPT_BARE,
    grounded: DIRECT_ANSWERER_PROMPT_GROUNDED,
    stamped: DIRECT_ANSWERER_PROMPT_STAMPED
  };

  it("each differ from the plain prompt in exactly one line", () => {
    // The before/after these prompts are used for is only a format measurement if nothing else moved.
    const plain = PLAIN_ANSWERER_PROMPT.split("\n");
    for (const candidate of Object.values(candidates)) {
      const direct = candidate.split("\n");
      expect(direct.length).toBe(plain.length);
      const differing = plain.map((line, i) => (line === direct[i] ? -1 : i)).filter((i) => i >= 0);
      expect(differing).toEqual([3]);
    }
  });

  it("differ from each other in exactly one clause, appended", () => {
    // The lineage is strict: bare ⊂ grounded ⊂ stamped, one appended clause at a time, so a
    // before/after between any two of them is one clause and no table can attribute two changes to one.
    const lineage = [DIRECT_ANSWERER_PROMPT_BARE, DIRECT_ANSWERER_PROMPT_GROUNDED, DIRECT_ANSWERER_PROMPT_STAMPED];
    for (let i = 1; i < lineage.length; i += 1) {
      const previous = (lineage[i - 1] as string).split("\n");
      const next = (lineage[i] as string).split("\n");
      expect(next.filter((line, index) => line !== previous[index])).toHaveLength(1);
      expect(next[3]?.startsWith(`${previous[3]} `)).toBe(true);
    }
  });

  it("pins the GROUNDED candidate by the hash every recorded run of it carries", () => {
    // `b3f6eafab5e1` is what `answer-format-arm.mjs` stamped on all 1527 rows of the
    // `default@10`/`oracledefault` arms in `~/fmt-out/after10.jsonl`, and those rows are the BEFORE
    // column of the stamped measurement. It hashes the first four lines of the built prompt, which is
    // the instruction block. If a refactor moves this constant by one byte, every one of those rows
    // stops being a valid BEFORE and this test says so before a table does not.
    const hash = createHash("sha256")
      .update(DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n").slice(0, 4).join("\n"))
      .digest("hex")
      .slice(0, 12);
    expect(hash).toBe("b3f6eafab5e1");
  });

  it("says what the memory timestamp is, without licensing invention", () => {
    // The stamped candidate exists because 90 of 320 temporal questions were abstained on with the
    // gold evidence in the prompt: the date was in a parenthesis the answerer had no reason to read.
    expect(DIRECT_ANSWERER_PROMPT_STAMPED).toContain("prefixed in parentheses with the date and time it was recorded");
    expect(DIRECT_ANSWERER_PROMPT_STAMPED).toContain("that memory's own stamp");
    // And it must not have become an instruction to answer regardless. cognee's arms abstain on 0 of
    // 1527 and a token-F1 grader never charges them for a wrong answer; buying that is the one move
    // this lane will not make, so the words that would buy it are forbidden here.
    for (const candidate of Object.values(candidates)) {
      expect(candidate).not.toMatch(/always answer|answer anyway|do not abstain|never say no information|make your best guess|guess/i);
    }
  });

  it("state no token count and no length bound", () => {
    // A prompt that asked for fewer tokens than the reference answer would be tuned to a
    // multiset-overlap grader. This test is what stops that from being added quietly later.
    for (const candidate of Object.values(candidates)) {
      expect(candidate).not.toMatch(
        /shortest|fewest|as short|at most|no more than|\bwords?\b|\btokens?\b|\bbrief\b|\bconcise\b/i
      );
    }
  });

  it("keep the abstention contract and the grounding restriction byte-identical", () => {
    const contract = "If the memories do not contain the answer, say exactly: no information available.";
    const grounding =
      "Use ONLY the memories below. Do not invent names, dates, numbers or places that do not appear in them.";
    for (const candidate of [...Object.values(candidates), PLAIN_ANSWERER_PROMPT]) {
      expect(candidate).toContain(contract);
      expect(candidate).toContain(grounding);
    }
  });

  it("resolves the shipped default to one of the declared candidates", () => {
    // Nothing may become the default that was not declared and measured as a candidate.
    expect(Object.values(candidates)).toContain(DIRECT_ANSWERER_PROMPT);
  });

  it("keeps the REJECTED candidate exported and out of the default", () => {
    // `STAMPED` failed its own pre-registered condition (a) on the development half: +0.0050 at
    // p=0.734, and +0.0000 with 48/48 discordant on the full 1527. It stays exported so the arm can
    // reproduce the measurement, and it must not be the default — which is the shape of a measurement
    // that came out negative, not a constant to try again later without re-running it.
    expect(DIRECT_ANSWERER_PROMPT).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(DIRECT_ANSWERER_PROMPT).not.toBe(DIRECT_ANSWERER_PROMPT_STAMPED);
  });
});
