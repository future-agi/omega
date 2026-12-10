import type { JsonObject, StudioReceiptAction } from "@omega/studio-protocol";
import { REVIEWER_NOTE_WITHHELD } from "./reviewer-notes.js";

/** Placeholder for an edited argument value when content capture is off (matches Studio UI and CLI). */
export const EDITED_VALUE_WITHHELD = "Edited value withheld (content capture off)";

export type ReviewNotes = { readonly reason?: unknown; readonly response?: unknown; readonly edits?: unknown };

/**
 * Mask the reviewer's free-text fields (`REVIEWER_NOTE_WITHHELD`) and the values of edited arguments
 * (`EDITED_VALUE_WITHHELD`; their names stay: they are the tool's or step's), not a wait answer. The run takes the
 * original decision; this is the view of it. An edit carries the whole argument object, so with `original` (the
 * reviewed arguments, the interrupt row's `input`) a key whose value equals the original is not an edited value: it
 * keeps that value (`untouched: "keep"`) or is left out (`"drop"`). Without `original` every key is masked.
 */
export function withholdDecisionNotes<T extends ReviewNotes>(decision: T, original?: unknown, untouched: "keep" | "drop" = "keep"): T {
  const hidden: Record<string, unknown> = {};
  for (const key of ["reason", "response"] as const) {
    if (Object.hasOwn(decision, key) && typeof decision[key] === "string" && decision[key] !== REVIEWER_NOTE_WITHHELD) {
      hidden[key] = REVIEWER_NOTE_WITHHELD;
    }
  }
  const edits = Object.hasOwn(decision, "edits") ? decision.edits : undefined;
  if (isRecord(edits)) {
    const reviewed = isRecord(original) ? original : undefined;
    const kept = (key: string) => reviewed !== undefined && Object.hasOwn(reviewed, key) && sameValue(edits[key], reviewed[key]);
    const masked = Object.fromEntries(Object.keys(edits)
      .filter((key) => untouched === "keep" || !kept(key))
      .map((key) => [key, kept(key) ? edits[key] : EDITED_VALUE_WITHHELD]));
    const keys = Object.keys(masked);
    if (keys.length !== Object.keys(edits).length || keys.some((key) => masked[key] !== edits[key])) hidden.edits = masked;
  }
  return Object.keys(hidden).length === 0 ? decision : { ...decision, ...hidden };
}

/**
 * Use the same projection before sealing a receipt, when reading audit rows, and on resolve replay. Mark a masked
 * response even if the literal text already matched the mask. With `original`, the entry names only edited keys.
 */
export function withholdReceiptNotes<T extends { readonly action: StudioReceiptAction; readonly detail?: JsonObject }>(receipt: T, original?: unknown): T {
  if ((receipt.action !== "interrupt.resolve" && receipt.action !== "run.resume") || receipt.detail == null) return receipt;
  let detail = withholdDecisionNotes(receipt.detail, original, "drop");
  if (Object.hasOwn(detail, "response") && typeof detail.response === "string" && !(Object.hasOwn(detail, "responseWithheld") && detail.responseWithheld === true)) {
    detail = { ...detail, responseWithheld: true };
  }
  if (isRecord(receipt.detail.edits) && detail.editsWithheld !== true) detail = { ...detail, editsWithheld: true };
  return detail === receipt.detail ? receipt : { ...receipt, detail };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Equal as JSON, whatever the order of an object's keys. */
function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
}
