// Plain-words helpers for annotation queue errors and add-run results, shared by the queue sheets.

import { STUDIO_ANNOTATION_QUEUE_NAME_PATTERN, type StudioCallerAbility, type StudioInfo } from "@omega/studio-protocol/client";
import { refusedOnAttempt, serverRefusedWords } from "../connection/caller-may.js";

const KNOWN: Readonly<Record<string, string>> = {
  queue_not_found: "That queue could not be found. It may have been deleted.",
  queue_exists: "A queue with that name already exists. Pick a different name.",
  queue_not_empty: "This queue still has runs waiting for review, or some items are outside your access. Nothing was deleted.",
  item_not_found: "That run is not in this queue any more.",
  item_reviewed: "That run has already been reviewed.",
  item_claimed: "Someone else is reviewing that run. Try again in a little while.",
  invalid_request: "Some of what you entered is not allowed. Check the fields and try again."
};
const FALLBACK = "Something went wrong. Please try again.";

export const NAME_RULE = "A queue name is 1 to 128 letters, digits, spaces or . _ : -, starting with a letter or digit.";
const nameOk = new RegExp(STUDIO_ANNOTATION_QUEUE_NAME_PATTERN);
/** Why a queue cannot have this name, or undefined. */
export function queueNameProblem(name: string): string | undefined {
  return nameOk.test(name) ? undefined : `${NAME_RULE} Please change the name.`;
}

/** The statuses of a run that has not ended: its last step's output is not its answer, so there is nothing to review yet. */
const UNFINISHED: Readonly<Record<string, string>> = {
  queued: "it has not started",
  running: "it is still running",
  waiting: "it waits for an approval or an answer",
  paused: "it is paused"
};
/** Why a run has no answer yet, or undefined when it has ended. */
export function unfinishedWords(status: string): string | undefined {
  return Object.hasOwn(UNFINISHED, status) ? UNFINISHED[status] : undefined;
}
/** Says that runs without an answer do not go into the queue. */
export function leftOutWords(count: number): string {
  return count === 1 ? "1 run has not ended, so it has no answer to review yet. It is left out." : `${count} runs have not ended, so they have no answer to review yet. They are left out.`;
}

function ownText(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  const found = (value as Record<string, unknown>)[key];
  return typeof found === "string" ? found : undefined;
}

/**
 * Turns a failed queue call into one plain sentence. A refusal (403) is said in the one refusal wording (caller-may.ts): "Your role
 * can't …" for `ability` when the caller's list (`info`) refuses it, else the server's refusal; never the generic line.
 */
export function queueErrorWords(error: unknown, ability?: StudioCallerAbility, info?: StudioInfo): string {
  const refused = ability === undefined ? serverRefusedWords(error) : refusedOnAttempt(error, ability, info);
  if (refused !== undefined) return refused;
  const code = ownText(error, "code");
  return code !== undefined && Object.hasOwn(KNOWN, code) ? KNOWN[code]! : FALLBACK;
}

/** Says how many runs were added and why any were skipped. */
export function skippedWords(skipped: readonly { runId: string; reason: string }[], added: number): string {
  const head = `Added ${added}.`;
  if (skipped.length === 0) return head;
  const queued = skipped.filter((item) => item.reason === "already_queued").length;
  const missing = skipped.length - queued;
  if (missing === 0) return `${head} ${queued} skipped: already in the queue.`;
  if (queued === 0) return `${head} ${missing} skipped (not available to you or not found).`;
  return `${head} ${skipped.length} skipped: ${queued} already in the queue, ${missing} not available to you or not found.`;
}

/** Says which queue the runs went into and how many were already there; `already` counts runs the page left out before sending. */
export function addedWords(queueName: string, added: number, skipped: readonly { runId: string; reason: string }[], already = 0): string {
  const queued = already + skipped.filter((item) => item.reason === "already_queued").length;
  const missing = skipped.filter((item) => item.reason !== "already_queued").length;
  const parts = [added === 0 ? `No runs were added to ${queueName}.` : `Added ${added} to ${queueName}.`];
  if (queued > 0) parts.push(`${queued} ${queued === 1 ? "was" : "were"} already in it.`);
  if (missing > 0) parts.push(`${missing} could not be added (not available to you or not found).`);
  return parts.join(" ");
}

/** A queue's progress from its own counts: "2 of 3 reviewed". */
export function reviewedWords(counts: { readonly pending: number; readonly done: number }): string {
  return `${counts.done} of ${counts.done + counts.pending} reviewed`;
}
