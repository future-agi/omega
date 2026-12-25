/**
 * Which rows of the engine come into the chat while the steps are closed, and which only stand in the list of steps.
 * Every row goes through {@link whereRowGoes}, so nothing can fill the chat and nothing vanishes without a trace.
 */
import type { TuiMessage } from "./types.js";

/**
 * - `always`   the person's messages, the answer, a message that failed
 * - `account`  who pays, budgets, access, sign-in: each different text once in a run, up to a bound
 * - `between`  what the agent says between two steps
 * - `note`     only in the list
 * - `secret`   the first one of a run, the others are notes
 * - `block`    not a row: the running rows or the closing row say it
 * - `checked`  a doubt about the finished work: only when the work is finished
 * - `other`    everything else, up to a bound
 */
export type RowPlace =
  "always" | "account" | "between" | "note" | "secret" | "block" | "checked" | "other";

/** The longest beginning that fits decides. */
const PLACES: readonly (readonly [string, RowPlace])[] = [
  ["a-final-", "always"],
  ["a-seg-", "between"],

  ["failover-", "account"],
  ["payer-", "account"],
  ["sys-payer", "account"],
  ["sentinel-budget-", "account"],
  ["full-access-", "account"],
  ["permission-mode-", "account"],
  ["approval-rule-", "account"],
  ["task-permission-", "account"],
  ["account-", "account"],
  ["access-", "account"],
  ["access-details-", "note"],
  ["sys-access-", "account"],
  ["unsaved-sign-in-", "account"],
  ["omega-withheld-", "account"],

  ["soc-plan-", "note"],
  ["soc-start-", "note"],
  ["soc-mesh-", "note"],
  ["soc-end-", "note"],
  ["soc-rollup-", "note"],
  ["progress-label-", "note"],
  ["context-recovery-", "note"],
  ["provider-recovery-", "note"],
  ["provider-recovery-failed-", "other"],
  ["autocompact-", "note"],
  ["autocompact-failed-", "other"],
  ["autocompact-stopped-", "other"],
  ["completion-file-check-", "note"],
  ["evidence-", "note"],
  ["evidence-finalization-", "other"],
  ["goal-iter-", "note"],
  ["replaced-change-", "note"],
  ["normal-turn-goal-open-", "note"],
  ["normal-turn-goal-continuation-", "note"],
  ["normal-turn-goal-continuation-failed-", "other"],

  ["tool-secret-", "secret"],

  ["tool-call-cap-", "block"],
  ["interrupt-", "block"],
  ["interrupt-left-", "other"], // programs that still run after Esc
  ["resume-", "block"],
  ["resume-held-", "other"],
  ["worked-", "block"],

  ["verify-caveat-", "checked"],
];

/** The message could not be answered: the engine writes that row as `sys-<number>`. */
export function isFailedMessage(message: Pick<TuiMessage, "id">): boolean {
  return /^sys-\d+$/u.test(message.id);
}

export function whereRowGoes(
  message: Pick<TuiMessage, "id" | "role" | "text" | "liveStream">,
): RowPlace {
  if (message.role === "user") return "always";
  // Also a row that takes a half-written answer off the screen: the person was reading it.
  if (isFailedMessage(message) || message.liveStream !== undefined) return "always";
  let best: readonly [string, RowPlace] | undefined;
  for (const entry of PLACES) {
    if (message.id.startsWith(entry[0]) && entry[0].length > (best?.[0].length ?? 0)) best = entry;
  }
  const place = best?.[1] ?? (message.role === "assistant" ? "always" : "other");
  // A file that should be there and is not: that is a warning, not a note about a check.
  return place === "note" &&
    message.id.startsWith("completion-file-check-") &&
    message.text.includes("File check failed")
    ? "checked"
    : place;
}
