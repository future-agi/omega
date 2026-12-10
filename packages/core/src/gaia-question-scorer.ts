/**
 * GAIA's answer scorer, ported to TypeScript from the benchmark's `question_scorer` (GAIA leaderboard
 * `scorer.py`, Apache-2.0). Scores from older runs that used {@link normalizedExactMatchScorer} are not
 * comparable with scores from this one; the evidence string names the scorer so a result says which ran.
 *
 * The rules, as in the original:
 * - a gold that parses as a number is compared as a number, after removing `$`, `%` and `,` from the answer
 *   (an answer that then does not parse never matches);
 * - otherwise a gold containing `,` or `;` is a list: both sides are split on those characters, the lists must
 *   have the same length, and each element is compared as a number (when the gold element is one) or as a
 *   string with whitespace removed and case folded, punctuation kept;
 * - otherwise both strings are compared with whitespace and ASCII punctuation removed and case folded.
 */
import type { HeldOutScorer } from "./held-out-answer-verifier.js";

/** The id the scorer writes into its evidence, so a summary says which scorer graded it. */
export const GAIA_QUESTION_SCORER_ID = "gaia-question-scorer/v1";

// Python's string.punctuation.
const PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g;

/** True when `answer` matches `gold` under GAIA's `question_scorer` rules. */
export function gaiaQuestionMatches(answer: string, gold: string): boolean {
  if (isFloat(gold)) {
    return normalizeNumber(answer) === Number(gold.trim());
  }
  if (/[,;]/.test(gold)) {
    const goldItems = gold.split(/[,;]/);
    const answerItems = answer.split(/[,;]/);
    if (goldItems.length !== answerItems.length) return false;
    return goldItems.every((goldItem, index) => {
      const answerItem = answerItems[index]!;
      return isFloat(goldItem)
        ? normalizeNumber(answerItem) === Number(goldItem.trim())
        : normalizeString(answerItem, false) === normalizeString(goldItem, false);
    });
  }
  return normalizeString(answer, true) === normalizeString(gold, true);
}

/** A {@link HeldOutScorer} for GAIA-style `answer` references, using {@link gaiaQuestionMatches}. */
export function gaiaQuestionScorer(): HeldOutScorer {
  return (output, reference) => {
    if (reference.kind !== "answer") {
      return { pass: false, reward: 0, evidence: `${GAIA_QUESTION_SCORER_ID} needs an "answer" reference, got "${reference.kind}"` };
    }
    const pass = gaiaQuestionMatches(output, reference.gold);
    return {
      pass,
      reward: pass ? 1 : 0,
      evidence: `${GAIA_QUESTION_SCORER_ID}: answer ${JSON.stringify(output)} ${pass ? "matches" : "does not match"} gold ${JSON.stringify(reference.gold)}`
    };
  };
}

// Python's float(): surrounding whitespace allowed, an empty or blank string is not a number.
function isFloat(text: string): boolean {
  const trimmed = text.trim();
  // JavaScript's Number() also reads 0x/0o/0b literals, which Python's float() rejects.
  return trimmed.length > 0 && !/^[+-]?0[xob]/i.test(trimmed) && !Number.isNaN(Number(trimmed));
}

// GAIA's normalize_number_str: drop $, % and commas; a value that does not parse becomes +inf (never equal).
function normalizeNumber(text: string): number {
  const cleaned = text.replace(/[$%,]/g, "");
  return isFloat(cleaned) ? Number(cleaned.trim()) : Number.POSITIVE_INFINITY;
}

// GAIA's normalize_str: remove all whitespace, optionally ASCII punctuation, then lowercase.
function normalizeString(text: string, removePunctuation: boolean): string {
  const noSpaces = text.replace(/\s/g, "");
  return (removePunctuation ? noSpaces.replace(PUNCTUATION, "") : noSpaces).toLowerCase();
}
