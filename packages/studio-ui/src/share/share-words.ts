// What the Share dialog says and the few facts it works out: one concern, pure. The wording is the page's contract with the
// person sharing: what a link shows, how long it lives, and what Revoke does.

import { StudioClientError } from "@omega/studio-protocol/client";

/** Shown before a link is created, and again beside the link that was. */
export const SHARE_WARNING = "Anyone with this link can see this run's input, its answer and its steps, until it expires or you revoke it.";
/** Why Share is not offered on a run that has not finished. */
export { SHARE_RUNNING_WORDS } from "./share-running.js";
/** Said in place of the dialog's form when the server has sharing switched off. */
export const SHARE_OFF_WORDS = "Sharing is turned off on this server.";
/** The page a revoked or expired link shows (the server's words). */
export const SHARE_GONE_WORDS = "This link has expired or was revoked";

/** The expiry choices: whole days inside the server's 1 to 90. */
export const EXPIRY_CHOICES: readonly { readonly days: number; readonly label: string }[] = [
  { days: 1, label: "1 day" }, { days: 7, label: "7 days" }, { days: 30, label: "30 days" }, { days: 90, label: "90 days" }
];
export const DEFAULT_EXPIRY_DAYS = 30;

/** The full link: the page's origin plus the server's path (never a Host the server guessed). */
export function fullLink(origin: string, path: string): string {
  return `${origin.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Whether an origin is this computer only: a link built on it opens here, not for the person it is sent to. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1" || host.endsWith(".localhost");
  } catch { return false; }
}
export const LOCAL_ONLY_NOTE = "This link opens on this computer only, while Studio runs here. To share it with someone else, serve the project with omega serve and create the link there.";

/** "Expires 22 Dec 2026, 10:00" in the reader's own time zone, or the raw text when it is not a date. */
export function expiryWords(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return `Expires ${iso}`;
  return `Expires ${date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}`;
}
export function createdWords(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return `Shared ${iso}`;
  return `Shared ${date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}`;
}

export type ShareProblem = { readonly kind: "off" } | { readonly kind: "failed"; readonly words: string };

/** A failed share call in words: sharing off is its own state; every other refusal says what the server said, or a plain failure. */
export function shareProblem(error: unknown): ShareProblem {
  if (error instanceof StudioClientError) {
    if (error.code === "share_disabled") return { kind: "off" };
    if (error.code === "run_not_terminal") return { kind: "failed", words: "Only a finished run can be shared. Wait for it to end, then try again." };
    if (error.code === "share_exists") return { kind: "failed", words: "This run already has a live link. Replace it to get a new one." };
    if (error.code === "actor_required" || error.code === "share_not_permitted") return { kind: "failed", words: error.message };
    if (error.status === 404) return { kind: "failed", words: "This run is gone, so it cannot be shared." };
    // A refusal is never a server that could not be reached; the sheet says it in the role's words (caller-may.ts) where it can.
    if (error.status === 403) return { kind: "failed", words: error.message.trim() === "" ? "The server refused this" : `The server refused this: ${error.message.trim()}` };
  }
  return { kind: "failed", words: "Could not reach this server. Try again." };
}

/** The line under Revoke's confirmation: what happens to the link. */
export const REVOKE_WORDS = `Revoke this link? Anyone who has it will see "${SHARE_GONE_WORDS}".`;
