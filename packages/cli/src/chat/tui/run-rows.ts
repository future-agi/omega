/**
 * Which rows of the engine come into the chat while the steps are closed, and which only stand in the list of steps.
 * Every row goes through {@link whereRowGoes}, so nothing can fill the chat and nothing vanishes without a trace.
 */
import type { TuiMessage } from "./types.js";

/**
 * - `always`   the person's messages, the answer, a message that failed, whether the chat is saved
 * - `account`  who pays, budgets, access, sign-in: each different text once in a run, up to a bound
 * - `between`  what the agent says between two steps
 * - `note`     only in the list; never a text that warns, refuses or asks
 * - `secret`   the first one of a run, the others are notes
 * - `block`    not a row: the running rows or the closing row say it
 * - `checked`  a doubt about the finished work: only when the work is finished
 * - `after`    it asks for the next message: below the answer
 * - `replaced` a newer version of a file was written over: the first ones by name, all of them counted at the end
 * - `other`    everything else, up to a bound
 */
export type RowPlace =
  | "always"
  | "account"
  | "between"
  | "note"
  | "secret"
  | "block"
  | "checked"
  | "after"
  | "replaced"
  | "other";

/** The longest beginning that fits decides. */
const PLACES: readonly (readonly [string, RowPlace])[] = [
  ["a-final-", "always"],
  // Written only when it changes, and the last one has to be the true one: it may come twice with the same text.
  ["sys-chat-saves-", "always"],
  ["a-seg-", "between"],

  ["failover-", "account"],
  ["payer-", "account"],
  ["sys-payer", "account"],
  ["sys-price-of-newest", "account"],
  ["sys-local-server", "account"],
  ["sentinel-budget-", "account"],
  ["limit-model-", "account"],
  ["sys-limit-model", "account"],
  ["silent-voice-", "account"],
  ["full-access-", "account"],
  ["git-left-alone-", "account"],
  ["permission-mode-", "account"],
  ["folder-level-", "account"], // the level that the folder had set is over
  ["approval-rule-", "account"],
  ["task-permission-", "account"],
  ["sched-waits-", "account"],
  ["words-go-along-", "account"],
  ["account-", "account"],
  ["access-", "account"],
  ["access-details-", "note"],
  ["sys-access-", "account"],
  ["unsaved-sign-in-", "account"],
  ["omega-withheld-", "account"],
  ["team-files-", "always"],
  ["swarms-", "always"], // why Omega speaks now: a swarm beside the chat has ended

  ["soc-plan-", "note"],
  ["soc-start-", "note"],
  ["soc-mesh-", "note"],
  ["soc-end-", "note"],
  ["soc-rollup-", "note"],
  ["progress-label-", "note"],
  ["provider-recovery-", "note"],
  ["stream-cut-", "note"],
  ["provider-recovery-failed-", "other"],
  // The others ask, refuse a message or answer Esc.
  ["autocompact-forecast-", "note"],
  ["autocompact-plan-", "note"],
  ["autocompact-start-", "note"],
  ["autocompact-receipt-", "note"],
  ["completion-file-check-", "note"],
  // A guess from the words of the message; the closing row says which steps ran.
  ["evidence-", "note"],
  // What was remembered or searched for the answer: nobody asked for it.
  ["mem-", "note"],
  // What Omega kept out of what it saved by itself. A fact that the person asked for says it in the chat.
  ["memory-left-out-", "note"],
  ["went-on-", "note"],
  ["evidence-finalization-", "other"],
  ["goal-iter-", "note"],
  ["replaced-change-", "replaced"],
  ["wrote-over-", "other"],
  ["normal-turn-goal-open-", "after"],
  ["agents-", "after"], ["project-checks-", "after"], // no agent has worked, though the answer above tells of some; which of the project's checks ran
  ["normal-turn-goal-continuation-", "note"],
  ["normal-turn-goal-continuation-failed-", "other"],

  ["tool-secret-", "secret"],

  ["context-recovery-", "block"],
  ["tool-call-cap-", "block"],
  ["no-progress-", "block"],
  ["interrupt-", "block"],
  ["interrupt-left-", "other"], // programs that still run after Esc
  ["resume-", "block"],
  ["resume-held-", "other"],
  ["worked-", "block"],

  ["verify-caveat-", "checked"],
  ["page-unseen-", "checked"],
];

/** The message could not be answered: the engine writes that row as `sys-<number>`, or in its parts. Without keys it speaks of an earlier try. */
export function isFailedMessage(message: Pick<TuiMessage, "id" | "trouble">): boolean {
  return /^sys-\d+$/u.test(message.id) || (message.trouble?.keys.length ?? 0) > 0;
}

export function whereRowGoes(
  message: Pick<TuiMessage, "id" | "role" | "text" | "liveStream" | "trouble">,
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
