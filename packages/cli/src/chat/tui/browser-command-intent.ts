/**
 * browser-command-intent — what a `/browser …` line ASKS FOR, decided in one place.
 *
 * THE DEFECT THIS OWNS (OMEGA-QA-014 / QA-0063, P0). `/help browser` documents the command as
 * "show the governed browser tools the agent can drive" — a read-only status verb. The TUI intercept
 * disagreed: it recognised `auto`, `approve` and `status`, and sent EVERYTHING ELSE, including a bare
 * `/browser` with no argument at all, into `current === "auto" ? "approve" : "auto"` — a toggle. Two
 * invocations of a documented status command therefore escalated browser autonomy to unattended, with
 * no echo of what the user typed left in the transcript. `/browser take` / `give` / `close` — real
 * verbs the registered command implements — landed in the same toggle branch and never reached it.
 *
 * THE RULE. A state change needs a verb that NAMES the state change. Everything else either reports
 * state or belongs to the registered `/browser` command. The default is never a mutation, so an
 * unrecognised or absent argument can no longer silently move a safety posture.
 *
 * Pure and total: one string in, one intent out, no I/O and no ambient state, so `slash.ts` routing
 * and the App handler read the SAME decision and cannot drift.
 */

import { describeBrowserAutonomy } from "../browser-approval-posture.js";
import type { ChatBrowserAutonomy } from "../operator-state.js";

/**
 * Autonomy postures the intent can explicitly select. Aliased to the operator-state type rather than
 * redeclared, so a new posture there is a type error here instead of a silently unhandled verb.
 */
export type BrowserAutonomyTarget = ChatBrowserAutonomy;

/** What a `/browser …` line asks for. */
export type BrowserCommandIntent =
  /** Report the tools + current autonomy. Read-only: bare `/browser`, `/browser status`, receipt flags. */
  | { readonly kind: "status" }
  /** Explicitly select a posture and say so: `/browser auto` | `/browser approve` (+ documented aliases). */
  | { readonly kind: "set"; readonly autonomy: BrowserAutonomyTarget }
  /** Explicitly flip the posture: `/browser toggle`. Still a change, but one the user named. */
  | { readonly kind: "toggle" }
  /** Not an autonomy verb — hand the whole line to the registered `/browser` command (take/give/close…). */
  | { readonly kind: "delegate" };

/** Aliases that select unattended browsing. Kept beside `approve`'s so the pair stays symmetric. */
const AUTO_VERBS = new Set(["auto", "on", "autonomous"]);
/** Aliases that select confirm-each-action browsing. */
const APPROVE_VERBS = new Set(["approve", "ask", "off", "gate"]);
/** Read-only verbs: they report, they never change anything. */
const STATUS_VERBS = new Set(["status", "show", "tools"]);
/** The one explicit flip verb. */
const TOGGLE_VERBS = new Set(["toggle", "flip"]);

/**
 * Decide what a `/browser` line asks for.
 *
 * `tail` is the argument text after the command token (may be empty). `hasReceiptFlag` reports
 * whether the line carried a receipt/JSON flag — a receipt REQUEST is a read, so it answers with
 * status rather than mutating (X-7 already established this for `--json`; the rule now covers every
 * argument-free form instead of only that one).
 */
export function parseBrowserCommandIntent(
  tail: string,
  options: { readonly hasReceiptFlag?: boolean } = {}
): BrowserCommandIntent {
  const verb = tail.trim().toLowerCase().split(/\s+/)[0] ?? "";
  if (verb.length === 0) {
    // Bare `/browser`, with or without a receipt flag. The documented behaviour, and the only safe
    // default: report. This is the line the P0 turned into a silent autonomy escalation.
    return { kind: "status" };
  }
  if (AUTO_VERBS.has(verb)) {
    return { kind: "set", autonomy: "auto" };
  }
  if (APPROVE_VERBS.has(verb)) {
    return { kind: "set", autonomy: "approve" };
  }
  if (STATUS_VERBS.has(verb)) {
    return { kind: "status" };
  }
  if (TOGGLE_VERBS.has(verb)) {
    return { kind: "toggle" };
  }
  // `take` / `give` / `close` and anything else: the registered command owns them. Delegating rather
  // than guessing means an unknown argument gets that command's own error, not a posture change.
  return options.hasReceiptFlag === true && verb.startsWith("-") ? { kind: "status" } : { kind: "delegate" };
}

/**
 * The one-line report for a read-only `/browser`: what the posture is and how to change it.
 *
 * GATE-CMP-003 — the `auto` half used to read "browser actions run unattended", which was true of all
 * 15 tools and contradicted the "approval-gated on risk" line the same screen printed below it. Both
 * halves now come from `describeBrowserAutonomy`, the same rule the gate enforces, so the sentence
 * cannot outlive the behaviour again.
 */
export function formatBrowserAutonomyStatus(current: BrowserAutonomyTarget): string {
  const change = current === "auto" ? "/browser approve" : "/browser auto";
  return `browser autonomy: ${describeBrowserAutonomy(current)}. Change it with ${change}.`;
}

/** The receipt printed when an EXPLICIT verb changed the posture. Names the new state and the verb's effect. */
export function formatBrowserAutonomyChange(next: BrowserAutonomyTarget): string {
  const undo = next === "auto"
    ? "/browser approve gates every browser action."
    : "/browser auto returns to read-only autonomy.";
  return `browser autonomy → ${describeBrowserAutonomy(next)}. ${undo}`;
}
