// Plain-words helpers for annotation queue errors and add-run results, shared by the queue sheets.

import type { StudioCallerAbility, StudioInfo } from "@omega/studio-protocol/client";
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
