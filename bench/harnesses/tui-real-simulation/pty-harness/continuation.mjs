// Bounded harness-side continuation for the PTY benchmark drive layer.
//
// DEFECT this addresses: the single-prompt driver treats "turn-settled" as
// terminal even when the model ran tools and then finished WITHOUT producing a
// written answer AND the task deliverable is not yet gradeable-complete. The
// official harnesses keep such agents going with a longer multi-step budget, so
// cutting off at the first settle under-powers agentic tasks.
//
// FIX: after a turn settles, if (a) the final answer is EMPTY and (b) the task
// is not yet gradeable-complete (no passing/required oracle), auto-issue a
// GENERIC continuation nudge up to N times WITHIN the existing wall-clock
// budget. The nudge carries NO task-specific content — only a general "you are
// not finished, keep working" mechanism — so the agent must still do the work
// and no official grader is loosened.

export const CONTINUATION_MAX_ENV = "TUI_SIM_MAX_CONTINUATIONS";
export const CONTINUATION_ENABLED_ENV = "TUI_SIM_CONTINUATIONS";
export const DEFAULT_MAX_CONTINUATIONS = 3;
// Absolute ceiling so a misconfigured env can never turn a bounded rescue into
// an unbounded loop; the per-task wall-clock budget is the real stop, this is a
// belt-and-suspenders cap.
export const CONTINUATION_HARD_CAP = 10;

// The GENERIC nudge. This is a fixed constant with no interpolation and no task
// input, so it is structurally impossible for it to carry a task-specific
// answer, key, value, count, or name. Keep it a general mechanism only.
export const CONTINUATION_PROMPT =
  "You have not finished yet — the task deliverable is not complete or verified. " +
  "Keep working until the task is fully done, then state your final answer.";

// Takes NO arguments on purpose: a caller cannot inject task content into it.
export function continuationPrompt() {
  return CONTINUATION_PROMPT;
}

function parseBoolean(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

/**
 * Resolve the continuation policy from the environment.
 *   TUI_SIM_MAX_CONTINUATIONS: integer N (default 3), clamped to [0, HARD_CAP].
 *   TUI_SIM_CONTINUATIONS:      optional explicit enable/disable override.
 * Continuation is enabled when max > 0 (and not explicitly disabled).
 */
export function resolveContinuationConfig(env = {}) {
  let max = DEFAULT_MAX_CONTINUATIONS;
  const rawMax = env[CONTINUATION_MAX_ENV];
  if (rawMax !== undefined && String(rawMax).trim() !== "") {
    const parsed = Number(rawMax);
    max = Number.isFinite(parsed) ? Math.max(0, Math.min(CONTINUATION_HARD_CAP, Math.floor(parsed))) : 0;
  }
  let enabled = max > 0;
  const rawEnabled = env[CONTINUATION_ENABLED_ENV];
  if (rawEnabled !== undefined && String(rawEnabled).trim() !== "") {
    enabled = parseBoolean(rawEnabled);
  }
  return { enabled: enabled && max > 0, max };
}

/**
 * True when the model finished the turn WITHOUT a written answer — "ran tools
 * but produced no final answer". Whitespace-only counts as empty.
 */
export function answerIsEmpty(answer) {
  return String(answer ?? "").trim().length === 0;
}

/**
 * ORACLE completeness signal only. A required/state oracle that has passed
 * (reward === 1) means the deliverable is verified-complete, so no continuation
 * is warranted even if the model wrote no closing summary. Answer-graded tasks
 * with no oracle report `false` here; the caller ANDs this with answerIsEmpty,
 * so a present written answer still stops continuation on its own.
 *
 * This NEVER loosens a grader: it only reads a pass that the official evaluator
 * already produced; it cannot manufacture one.
 */
export function oracleGradeableComplete(oracle) {
  if (oracle === undefined || oracle === null) return false;
  if (oracle.pass === true) return true;
  if (typeof oracle.reward === "number" && oracle.reward >= 1) return true;
  return false;
}

/**
 * Decide whether to auto-issue one more bounded continuation nudge.
 *
 * Continue ONLY when every condition holds:
 *   - continuation is enabled,
 *   - the deliverable is not oracle-complete (verifier reward not 1),
 *   - the final answer is EMPTY (agent finished without writing one),
 *   - fewer than N continuations have been issued,
 *   - wall-clock budget remains (when a remaining budget is supplied).
 *
 * A settle WITH a real answer (answerEmpty !== true) or a passing oracle
 * (oracleComplete === true) never continues.
 */
export function evaluateContinuation({
  config,
  continuationsUsed,
  answerEmpty,
  oracleComplete,
  remainingBudgetMs,
} = {}) {
  const enabled = config?.enabled === true;
  const max = Number(config?.max) || 0;
  const used = Number(continuationsUsed) || 0;
  if (!enabled) return { continue: false, reason: "disabled" };
  if (oracleComplete === true) return { continue: false, reason: "oracle-complete" };
  if (answerEmpty !== true) return { continue: false, reason: "answer-present" };
  if (used >= max) return { continue: false, reason: "max-continuations-reached" };
  if (remainingBudgetMs !== undefined && Number(remainingBudgetMs) <= 0) {
    return { continue: false, reason: "budget-exhausted" };
  }
  return { continue: true, reason: "continue" };
}
