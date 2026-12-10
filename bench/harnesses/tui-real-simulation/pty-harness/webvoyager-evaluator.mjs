// WebVoyager (MinorJerry/WebVoyager) deterministic golden-answer evaluator.
//
// Official WebVoyager scoring is a GPT-4V judge over screenshots. This program
// deliberately substitutes a DETERMINISTIC reference-answer matcher on the
// subset of tasks whose official reference answer (data/reference_answer.json)
// is labelled type="golden" and parses into concrete checkable fact tokens
// (CORPUS-REBUILD Tier 2 decision). There is NO LLM judge anywhere in the
// runnable path. Tasks with a type="possible" (time-varying) reference or a
// non-checkable golden reference are runnable:false and fail closed here.
//
// One concern: WebVoyager answer classification + deterministic grading.
// Reference answer text is operator-side only: results carry pass/fail and
// counts, never reference content.
import { createHash } from "node:crypto";

export const WEBVOYAGER_FAMILY = "webvoyager";
export const WEBVOYAGER_ORACLE_KIND = "webvoyager-golden-answer-match/v1";
export const WEBVOYAGER_GOLD_CHECK_KIND = "webvoyager-gold-check/v1";
export const WEBVOYAGER_GOLD_ENV = "TUI_SIM_WEBVOYAGER_GOLD";
export const WEBVOYAGER_SOURCE =
  "github:MinorJerry/WebVoyager data/reference_answer.json golden subset, deterministic normalized fact-token match (official GPT-4V judge deliberately not used)";

const MAX_TOKENS = 12;
const MAX_TOKEN_LENGTH = 60;
const CJK_PATTERN = /[぀-ヿ㐀-鿿豈-﫿]/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isWebVoyagerTask(task) {
  return String(task?.family ?? "") === WEBVOYAGER_FAMILY && isRecord(task?.webvoyager);
}

/**
 * Deterministic normalization shared by reference tokens and agent answers:
 * NFKC fold, lowercase, trademark glyphs dropped, every non-letter/digit
 * (including punctuation and quotes) collapsed to a single space.
 */
export function normalizeWebVoyagerText(value) {
  return String(value ?? "")
    .replace(/[™®℠©]/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

const NON_CHECKABLE_MARKERS = [
  { pattern: /<[^<>]{1,120}>/u, reason: "golden reference contains a placeholder (e.g. <Ingredients>)" },
  { pattern: /(^|[\s,;])action\s*:/iu, reason: "golden reference describes a UI action, not a checkable answer" },
  { pattern: /^any\s+\d+\s+of\b/iu, reason: "golden reference allows any-N-of alternatives, not a single checkable answer" },
];

/**
 * Parse one official golden reference answer into the deterministic fact
 * tokens an agent answer must contain. Quoted spans ('...' / "...") are one
 * token each (titles legitimately contain commas); parenthetical asides are
 * annotator hints and are dropped; the remainder splits on the dataset's
 * list separators (';' and ','). A comma-list's final item is joined with a
 * grammatical conjunction ("..., and X" / "..., or X"); that leading "and"/"or"
 * is list glue, never part of the fact, so it is stripped from split items — but
 * NOT from quoted titles, which may legitimately begin with the word. Returns
 * { checkable:false, reason } for placeholders, action descriptions,
 * any-N-of alternatives, and prose.
 */
export function parseWebVoyagerGoldenTokens(ans) {
  const raw = String(ans ?? "").trim();
  if (raw.length === 0) return { checkable: false, reason: "golden reference is empty" };
  if (/^-{2,}$/u.test(raw)) return { checkable: false, reason: "golden reference is a placeholder dash line" };
  for (const marker of NON_CHECKABLE_MARKERS) {
    if (marker.pattern.test(raw)) return { checkable: false, reason: marker.reason };
  }
  const quoted = [];
  let text = raw.replace(/"([^"]{1,160})"/gu, (match, inner) => {
    quoted.push(inner);
    return " ";
  });
  text = text.replace(/(^|[\s,;:(])'([^']{1,160})'(?=[\s,;:.!?)]|$)/gu, (match, lead, inner) => {
    quoted.push(inner);
    return `${lead} `;
  });
  text = text.replace(/\([^()]{0,160}\)/gu, " ");
  const tokens = [];
  const addToken = (piece, stripListConjunction) => {
    let normalized = normalizeWebVoyagerText(piece);
    if (stripListConjunction) normalized = normalized.replace(/^(?:and|or)\s+/u, "");
    if (normalized.length === 0) return;
    if (!tokens.includes(normalized)) tokens.push(normalized);
  };
  for (const piece of quoted) addToken(piece, false);
  for (const piece of text.split(/[;,]/u)) addToken(piece, true);
  if (tokens.length === 0) return { checkable: false, reason: "golden reference has no checkable fact tokens" };
  if (tokens.length > MAX_TOKENS) {
    return { checkable: false, reason: `golden reference requires more than ${MAX_TOKENS} facts; too compound to match deterministically` };
  }
  const longest = Math.max(...tokens.map((token) => token.length));
  if (longest > MAX_TOKEN_LENGTH) {
    return { checkable: false, reason: "golden reference is prose, not a short checkable fact" };
  }
  return { checkable: true, tokens };
}

/**
 * Classify one official reference entry ({ type, ans }) into the runnable
 * verdict the corpus builder stamps on each record. Only type="golden" with
 * checkable tokens is runnable; everything else needs the multimodal judge.
 */
export function classifyWebVoyagerReference(reference) {
  if (!isRecord(reference) || typeof reference.ans !== "string") {
    return { runnable: false, reason: "no reference answer in official data/reference_answer.json; needs multimodal judge / open-ended" };
  }
  if (reference.type !== "golden") {
    return { runnable: false, reason: "reference is type='possible' (time-varying observation); needs multimodal judge / open-ended" };
  }
  const parsed = parseWebVoyagerGoldenTokens(reference.ans);
  if (!parsed.checkable) {
    return { runnable: false, reason: `${parsed.reason}; needs multimodal judge / open-ended` };
  }
  // Self-consistency gate: the golden reference text itself must pass its own
  // matcher. Structured answers (math formulas, load-bearing parentheses,
  // mid-answer insertions) fail this by construction and are honestly
  // excluded instead of being stuck permanently ungradeable.
  if (!matchWebVoyagerGoldenAnswer(parsed.tokens, reference.ans).pass) {
    return {
      runnable: false,
      reason: "golden reference does not survive deterministic tokenization (structured/formula answer); needs multimodal judge / open-ended",
    };
  }
  return { runnable: true, tokens: parsed.tokens };
}

export function webVoyagerMatchTokensSha256(tokens) {
  return createHash("sha256").update(JSON.stringify(tokens)).digest("hex");
}

/**
 * Gradeability predicate (select-batch shape): supported iff the record is a
 * webvoyager task marked runnable whose stored reference still classifies as
 * runnable and still derives the exact tokens stamped at corpus-build time.
 */
export function webVoyagerEvaluatorSupport(task) {
  if (!isWebVoyagerTask(task)) return { supported: false, reason: "task is not in the webvoyager family" };
  if (task.runnable !== true) {
    return { supported: false, reason: String(task.runnableReason ?? "task is marked runnable:false") };
  }
  const classified = classifyWebVoyagerReference(task.webvoyager.reference);
  if (!classified.runnable) return { supported: false, reason: classified.reason };
  const stored = task.webvoyager.matchTokens;
  if (stored !== undefined) {
    if (!Array.isArray(stored) || JSON.stringify(stored) !== JSON.stringify(classified.tokens)) {
      return { supported: false, reason: "stored matchTokens drifted from the reference answer; refusing to grade" };
    }
  }
  return { supported: true, tokens: classified.tokens };
}

/**
 * Deterministic match: the normalized agent answer must contain every golden
 * fact token on a word boundary (space-padded containment). CJK tokens use
 * raw containment because CJK text has no space boundaries. Conservative by
 * construction: paraphrases can false-fail, unrelated answers cannot pass.
 */
export function matchWebVoyagerGoldenAnswer(tokens, answer) {
  const normalizedAnswer = ` ${normalizeWebVoyagerText(answer)} `;
  const checks = tokens.map((token, index) => ({
    id: `golden_fact_${index + 1}`,
    pass: CJK_PATTERN.test(token)
      ? normalizedAnswer.includes(token)
      : normalizedAnswer.includes(` ${token} `),
  }));
  return {
    pass: checks.length > 0 && checks.every((check) => check.pass),
    checks,
    matchedCount: checks.filter((check) => check.pass).length,
  };
}

function result({ pass, checks, evidence }) {
  return {
    kind: WEBVOYAGER_ORACLE_KIND,
    required: true,
    pass,
    checks,
    source: WEBVOYAGER_SOURCE,
    evidence,
  };
}

/**
 * Grade one WebVoyager task from the agent's extracted final answer. Returns
 * undefined for non-webvoyager tasks so it can sit in the batch-drive oracle
 * chain; fails closed (never passes) when the task is not deterministically
 * gradeable or no answer was produced. Reference values never appear in the
 * result — checks carry ids and booleans only.
 */
export function evaluateWebVoyagerTask({ task, answer } = {}) {
  if (!isWebVoyagerTask(task)) return undefined;
  const support = webVoyagerEvaluatorSupport(task);
  if (!support.supported) {
    return result({
      pass: false,
      checks: [{ id: "deterministic_reference_available", pass: false, evidence: { reason: support.reason } }],
      evidence: { evaluated: false, failClosed: true },
    });
  }
  if (typeof answer !== "string" || answer.trim().length === 0) {
    return result({
      pass: false,
      checks: [{ id: "final_answer_present", pass: false, evidence: { received: typeof answer } }],
      evidence: { evaluated: false, failClosed: true },
    });
  }
  const match = matchWebVoyagerGoldenAnswer(support.tokens, answer);
  return result({
    pass: match.pass,
    checks: match.checks.map((check) => ({
      ...check,
      evidence: { comparison: "webvoyager-normalized-golden-fact-include" },
    })),
    evidence: {
      evaluated: true,
      referenceValuesRedacted: true,
      tokenCount: support.tokens.length,
      matchedCount: match.matchedCount,
      matchTokensSha256: webVoyagerMatchTokensSha256(support.tokens),
      liveWebDriftCaveat: "reference is the pinned 2024 golden annotation; live-site drift can invalidate it",
    },
  });
}

/**
 * Flag-gated grader self-check for corpus validation only (never agent runs):
 * the golden reference text itself must pass its own matcher, and a nonsense
 * negative control must fail. The receipt carries statuses only.
 */
export function runWebVoyagerGoldCheck(task, options = {}) {
  const env = options.env ?? process.env;
  if (options.confirmGold !== true && env[WEBVOYAGER_GOLD_ENV] !== "1") {
    throw new Error(`WebVoyager gold self-check is gated: pass confirmGold or set ${WEBVOYAGER_GOLD_ENV}=1`);
  }
  if (!isWebVoyagerTask(task)) throw new Error("WebVoyager gold self-check requires a webvoyager task");
  const golden = evaluateWebVoyagerTask({ task, answer: String(task.webvoyager?.reference?.ans ?? "") });
  const negative = evaluateWebVoyagerTask({
    task,
    answer: "omega webvoyager negative control zqxjkv 0xdeadbeef unrelated nonsense",
  });
  return {
    kind: WEBVOYAGER_GOLD_CHECK_KIND,
    taskId: task.id ?? null,
    goldenPass: golden?.pass === true,
    negativeControlPass: negative?.pass === true,
    pass: golden?.pass === true && negative?.pass !== true,
  };
}
