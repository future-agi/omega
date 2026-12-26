/**
 * W4-04 — receipt copy for the standing `/goal` loop (presentation only; the state machine +
 * decisions live in ./goal-loop.ts). Plain words, mechanism-not-mythology: every line is true to the
 * receipt it renders. The live controller prints these; ./goal-loop.test.ts pins each string.
 */
import type {
  GoalLoopIterationReceipt,
  GoalLoopSnapshot,
  GoalLoopStartReceipt,
  GoalLoopStopReason,
  GoalLoopStopReceipt
} from "./goal-loop.js";

/** `3100 → "3.1k"`, `8_200_000 → "8.2M"`, `900 → "900"`, `0 → "0"`. */
export function formatGoalTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v >= 999_950) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  return v < 1000 ? String(v) : `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
}

const STOP_REASON_PHRASE: Record<GoalLoopStopReason, string> = {
  "objective-met": "objective met",
  "objective-unverified": "completion unverified (no acceptance receipt)",
  "objective-unchecked": "the goal looks reached, but nobody could check it",
  blocked: "the model reported it's blocked and needs your input",
  "max-iterations": "reached the iteration budget",
  "token-budget": "reached the token budget",
  stalled: "stalled — no measurable progress",
  "nothing-new": "five rounds changed nothing",
  "turn-failed": "the last turn failed",
  stopped: "you stopped it",
  interrupted: "you interrupted it (Esc)"
};

export function formatGoalLoopStart(receipt: GoalLoopStartReceipt): string {
  const b = receipt.budget;
  const iters = b.maxIterations === undefined ? "no number of iterations" : `up to ${b.maxIterations} iterations`;
  const tokens = b.maxTokens !== undefined ? `≤ ${formatGoalTokens(b.maxTokens)} tokens` : `no token cap`;
  const isOpen = b.maxIterations === undefined && b.maxTokens === undefined;
  return [
    `▶ goal loop started — "${receipt.objective}"`,
    isOpen
      ? "  it goes on until the goal is met; --max-iterations N or --max-tokens T sets a limit"
      : `  budget: ${iters} · ${tokens}`,
    `  each iteration runs a real turn · stop anytime with /goal stop (or Esc)`
  ].join("\n");
}

export function formatGoalLoopIteration(receipt: GoalLoopIterationReceipt): string {
  const total =
    receipt.maxTokens !== undefined
      ? `${formatGoalTokens(receipt.tokensSpent)}/${formatGoalTokens(receipt.maxTokens)} tokens`
      : `${formatGoalTokens(receipt.tokensSpent)} tokens total`;
  const tail = receipt.decision === "continue" ? "continuing" : `stopping — ${STOP_REASON_PHRASE[receipt.stopReason ?? "stopped"]}`;
  const iteration = `${receipt.iteration}${receipt.maxIterations === undefined ? "" : `/${receipt.maxIterations}`}`;
  return `◈ goal iteration ${iteration} · ${formatGoalTokens(receipt.tokensThisIteration)} tokens this turn · ${total} · ${tail}`;
}

/** A goal that pauses says it in one sentence, with the way to go on. */
const PAUSED: Partial<Record<GoalLoopStopReason, string>> = {
  "objective-unchecked": "The goal looks reached, but nobody could check it: the model did not answer. /goal resume goes on.",
  "nothing-new": "Five rounds changed nothing. /goal resume goes on."
};

export function formatGoalLoopStop(receipt: GoalLoopStopReceipt): string {
  const paused = PAUSED[receipt.stopReason];
  if (paused !== undefined) return paused;
  const iters = `${receipt.iterationsCompleted} iteration${receipt.iterationsCompleted === 1 ? "" : "s"}`;
  return `■ goal loop stopped — ${STOP_REASON_PHRASE[receipt.stopReason]} after ${iters} · ${formatGoalTokens(receipt.tokensSpent)} tokens`;
}

/** Shown when `/goal stop` (or a status verb) runs with no loop active. */
export function formatGoalLoopNotRunning(): string {
  return "no standing goal loop is running — start one with /goal run <objective> [--max-iterations N] [--max-tokens T]";
}

/** Shown when `/goal resume` finds no goal that is paused. */
export function formatGoalLoopNothingToResume(): string {
  return "No goal is paused. /goal run <objective> starts one.";
}

/** Status line for `/goal run` (bare) while a loop is active. */
export function formatGoalLoopStatus(snapshot: GoalLoopSnapshot): string {
  return [
    `▶ goal loop running — "${snapshot.objective}"`,
    `  ${snapshot.iterationsCompleted}${snapshot.budget.maxIterations === undefined ? "" : `/${snapshot.budget.maxIterations}`} iterations done · ${formatGoalTokens(snapshot.tokensSpent)} tokens spent`,
    `  stop anytime with /goal stop (or Esc)`
  ].join("\n");
}

/** Shown when `/goal run --bad-flag` (or similar) can't be parsed — teaches the exact usage. */
export function formatGoalLoopStartError(message: string): string {
  return `${message}\nusage: /goal run <objective> [--max-iterations N] [--max-tokens T]`;
}
