// GAIA official deterministic grader — a line-faithful JavaScript port of the
// benchmark's `question_scorer` (number exact-match after format stripping,
// comma/semicolon list element-wise match, string whitespace/punctuation/case
// normalization). No LLM judge anywhere.
//
// Ported from the official GAIA leaderboard scorer:
//   https://huggingface.co/spaces/gaia-benchmark/leaderboard/blob/9f133d71362e77b3539f1514f31b9c101a545fec/scorer.py
//   (space revision 9f133d71362e77b3539f1514f31b9c101a545fec,
//    scorer.py sha256 0d44c07f3046eec521697c22e3eaca8719cc81e422a8eaf32695c5f22bdac6e2)
//
// One concern: answer scoring for the "gaia" family. Corpus building lives in
// gaia-corpus.mjs; runtime wiring is documented in INTEGRATION-gaia.md.
import { createHash } from "node:crypto";

export const GAIA_SCORER_KIND = "gaia-question-scorer/v1";
export const GAIA_SCORER_SOURCE = {
  url: "https://huggingface.co/spaces/gaia-benchmark/leaderboard/blob/9f133d71362e77b3539f1514f31b9c101a545fec/scorer.py",
  space: "gaia-benchmark/leaderboard",
  revision: "9f133d71362e77b3539f1514f31b9c101a545fec",
  sha256: "0d44c07f3046eec521697c22e3eaca8719cc81e422a8eaf32695c5f22bdac6e2",
};

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

// Python `string.punctuation` — the exact 32 ASCII characters str.translate
// removes in normalize_str(remove_punct=True).
const PY_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/gu;

// Python `re.sub(r"\s", "", ...)` on str operates in unicode mode: ASCII
// whitespace, \x1c-\x1f, \x85, NBSP, and the unicode space separators. JS \s
// differs slightly (it includes U+FEFF but not \x1c-\x1f/\x85), so the class
// is written out to mirror Python exactly.
const PY_WHITESPACE = /[\t\n\v\f\r \x1c\x1d\x1e\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/gu;

const PY_FLOAT_INF_NAN = /^[+-]?(?:infinity|inf|nan)$/iu;
// Python float literal syntax: optional sign, digits with single underscores
// strictly between digits, optional fraction, optional exponent. "5." and ".5"
// parse; "." / "1_" / "_1" / "1__0" do not.
const PY_FLOAT_NUMBER = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/u;

/**
 * Parse a string the way Python's float() does. Returns a number (possibly
 * NaN/Infinity, which float() accepts as literals) or undefined when Python
 * would raise ValueError.
 */
export function pythonFloat(raw) {
  const text = String(raw).trim();
  if (text.length === 0) return undefined;
  if (PY_FLOAT_INF_NAN.test(text)) {
    if (/nan$/iu.test(text)) return NaN;
    return text.startsWith("-") ? -Infinity : Infinity;
  }
  if (!PY_FLOAT_NUMBER.test(text)) return undefined;
  return Number(text.replaceAll("_", ""));
}

/** Mirrors scorer.py is_float: does the value parse as a Python float? */
export function isPythonFloat(value) {
  return pythonFloat(value) !== undefined;
}

/**
 * Mirrors scorer.py normalize_number_str: strip "$", "%", "," then float();
 * unparseable strings become +Infinity (the official sentinel), which can
 * never equal a finite ground truth.
 */
export function normalizeNumberStr(numberStr) {
  let text = String(numberStr);
  for (const char of ["$", "%", ","]) text = text.replaceAll(char, "");
  return pythonFloat(text) ?? Infinity;
}

/** Mirrors scorer.py split_string: re.split("[,;]", s). */
export function splitString(value, charList = [",", ";"]) {
  return String(value).split(new RegExp(`[${charList.join("")}]`, "u"));
}

/**
 * Mirrors scorer.py normalize_str: remove all whitespace, lowercase, and
 * (optionally) strip ASCII punctuation.
 */
export function normalizeStr(inputStr, removePunct = true) {
  const noSpaces = String(inputStr).replace(PY_WHITESPACE, "");
  if (removePunct) return noSpaces.toLowerCase().replace(PY_PUNCTUATION, "");
  return noSpaces.toLowerCase();
}

/**
 * The official GAIA question_scorer, verbatim logic:
 * - ground truth parses as a float -> exact numeric equality after
 *   normalize_number_str on the model answer;
 * - ground truth contains "," or ";" -> element-wise list comparison (numbers
 *   numerically, strings normalized WITHOUT punctuation removal), lengths must
 *   match;
 * - otherwise -> normalized string equality (punctuation removed).
 * Returns { pass, mode } so callers can report which branch graded.
 */
export function questionScorer(modelAnswer, groundTruth) {
  const gt = String(groundTruth ?? "");
  // scorer.py: `if model_answer is None: model_answer = "None"`.
  const answer = modelAnswer === null || modelAnswer === undefined ? "None" : String(modelAnswer);

  if (isPythonFloat(gt)) {
    const normalized = normalizeNumberStr(answer);
    const reference = pythonFloat(gt);
    // NaN never equals NaN — identical to Python float equality.
    return { pass: normalized === reference, mode: "number" };
  }

  if ([...gt].some((char) => char === "," || char === ";")) {
    const gtElems = splitString(gt);
    const maElems = splitString(answer);
    if (gtElems.length !== maElems.length) {
      return { pass: false, mode: "list", lengthMismatch: true };
    }
    let pass = true;
    for (let index = 0; index < gtElems.length; index++) {
      const gtElem = gtElems[index];
      const maElem = maElems[index];
      if (isPythonFloat(gtElem)) {
        if (normalizeNumberStr(maElem) !== pythonFloat(gtElem)) pass = false;
      } else if (normalizeStr(maElem, false) !== normalizeStr(gtElem, false)) {
        pass = false;
      }
    }
    return { pass, mode: "list", elements: gtElems.length };
  }

  return { pass: normalizeStr(answer) === normalizeStr(gt), mode: "string" };
}

const FINAL_ANSWER_MARKER = /final\s*answer\s*:/giu;

/**
 * Harness plumbing (not part of the official scorer): GAIA's answer protocol
 * asks agents to report "FINAL ANSWER: <answer>". When the transcript answer
 * contains that marker, grade only what follows the LAST occurrence; otherwise
 * grade the whole trimmed answer. Never touches reference material.
 */
export function extractGaiaFinalAnswer(text) {
  const value = String(text ?? "");
  let lastIndex = -1;
  let lastLength = 0;
  for (const match of value.matchAll(FINAL_ANSWER_MARKER)) {
    lastIndex = match.index;
    lastLength = match[0].length;
  }
  if (lastIndex < 0) return { answer: value.trim(), extractedVia: "whole-answer" };
  // The protocol is single-line; keep the marker's line so stray trailing
  // prose on later lines cannot corrupt a correct final answer.
  const tail = value.slice(lastIndex + lastLength);
  const line = tail.split(/\r?\n/u, 1)[0] ?? "";
  const answer = (line.trim().length > 0 ? line : tail).trim();
  return { answer, extractedVia: "final-answer-marker" };
}

export function isGaiaTask(task) {
  return String(task?.family ?? "") === "gaia"
    && task?.gaia !== null && typeof task?.gaia === "object";
}

/**
 * Deterministic oracle for one GAIA corpus record. The reference answer is
 * read ONLY from the operator-side redacted oracle block and never echoed:
 * evidence carries a sha256 of the reference, the grading mode, and the model
 * answer preview — never the gold.
 *
 * Returns undefined for non-GAIA tasks so it can sit in the batch-drive
 * oracle chain like the other family evaluators.
 */
export function evaluateGaiaAnswer(task, rawAnswer) {
  if (!isGaiaTask(task)) return undefined;
  const gold = task?.oracle?.finalAnswer;
  if (typeof gold !== "string" || gold.trim().length === 0) {
    return {
      kind: GAIA_SCORER_KIND,
      required: true,
      pass: false,
      error: "GAIA task record is missing its operator-side oracle.finalAnswer",
    };
  }
  const extraction = extractGaiaFinalAnswer(rawAnswer);
  const scored = questionScorer(extraction.answer, gold);
  return {
    kind: GAIA_SCORER_KIND,
    required: true,
    pass: scored.pass === true,
    evidence: {
      referenceValuesRedacted: true,
      referenceSha256: sha256Hex(gold),
      mode: scored.mode,
      ...(scored.lengthMismatch === true ? { lengthMismatch: true } : {}),
      ...(typeof scored.elements === "number" ? { elements: scored.elements } : {}),
      extractedVia: extraction.extractedVia,
      answerPresent: extraction.answer.length > 0,
      answerPreview: extraction.answer.slice(0, 300),
      level: task?.gaia?.level ?? null,
      scorer: GAIA_SCORER_SOURCE,
    },
    source: `GAIA official question_scorer port (${GAIA_SCORER_SOURCE.space}@${GAIA_SCORER_SOURCE.revision.slice(0, 8)} scorer.py) for ${String(task?.id ?? "unknown")}`,
  };
}
