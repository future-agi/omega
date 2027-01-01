import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { answerInWords, couldBeYes, saysNo, saysSomething, soundsLikeYes } from "../../answer-words.js";
import { CONSENT_SHORTCUT_ARM_MS, ENTER_KEY, type KeyNotUsed } from "../consent-gesture.js";
import { approvalEnterDefault, type ApprovalTierInput } from "./approval-default-tier.js"; import { nextPressCounts } from "../terminal-input-guard.js";

/**
 * What an approval card offers and which key stands for which choice: no Ink and no React. When a key counts is the
 * same for every question of Omega and stands in `consent-gesture.ts`. `ApprovalOverlay.tsx` exports the names here again.
 */

/** How much each decision grants. The choices are listed in this order, the smallest first. */
export const APPROVAL_PERMISSION_RANK = {
  deny: 0,
  once: 1,
  session: 2,
  always: 3
} as const satisfies Record<TuiApprovalDecision, number>;

/** Decisions that are saved and outlive this run. The card asks once more before it takes one. */
export const PERSISTED_DECISIONS: readonly TuiApprovalDecision[] = ["always"] as const;

/** Sort any subset into menu order: least permissive first. */
function byPermission(opts: readonly TuiApprovalDecision[]): readonly TuiApprovalDecision[] {
  return [...opts].sort((a, b) => APPROVAL_PERMISSION_RANK[a] - APPROVAL_PERMISSION_RANK[b]);
}

const ALL_OPTS: readonly TuiApprovalDecision[] = byPermission(
  Object.keys(APPROVAL_PERMISSION_RANK) as readonly TuiApprovalDecision[]
);
const OPTS_NO_ALWAYS: readonly TuiApprovalDecision[] = ALL_OPTS.filter((option) => option !== "always");
const BROWSER_LOGIN_OPTS: readonly TuiApprovalDecision[] = byPermission(["once", "deny"]);

/** The digit of each choice, the same on every card. `deny` has none: Esc is its key. */
export const APPROVAL_SHORTCUT_DIGITS: Readonly<Partial<Record<TuiApprovalDecision, string>>> = {
  once: "1",
  session: "2",
  always: "3"
};

/** Hermes-style inline rejection-with-steering shortcut key (`t` = Tell instead). */
export const APPROVAL_TELL_KEY = "t";

/** Compact primary choice summary keeping Allow once front-and-center (never hidden behind a dropdown). */
export function approvalPrimaryChoicesSummary(opts: readonly TuiApprovalDecision[]): string {
  const parts: string[] = [];
  if (opts.includes("once")) parts.push("1 Allow once");
  if (opts.includes("session")) parts.push("2 Allow for session");
  if (opts.includes("always")) parts.push("3 Always allow");
  if (opts.includes(SAFE_DECISION)) parts.push("Esc Deny");
  if (opts.includes(SAFE_DECISION)) parts.push(`${APPROVAL_TELL_KEY} Tell instead`);
  return parts.join(" · ");
}

/** True when pressing `ch` should enter inline `t` Tell-instead steering mode on an approval card. */
export function isTellInsteadKey(
  ch: string,
  key: { readonly ctrl?: boolean; readonly meta?: boolean; readonly shift?: boolean },
  opts: readonly TuiApprovalDecision[]
): boolean {
  return ch === APPROVAL_TELL_KEY && key.ctrl !== true && key.meta !== true && opts.includes(SAFE_DECISION);
}

/** Normalize the user's Tell-instead correction passed back as the denial reason. */
export function normalizeTellInsteadReason(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The choice a digit stands for, on a card that offers it. */
export function approvalDigitDecision(digit: string, opts: readonly TuiApprovalDecision[]): TuiApprovalDecision | undefined {
  return opts.find((option) => APPROVAL_SHORTCUT_DIGITS[option] === digit);
}

/** The key a card advertises on an option's pill, or undefined when that key would not work now. */
export function approvalOptionKey(
  option: TuiApprovalDecision,
  shown: { readonly digits: boolean; readonly esc: boolean }
): string | undefined {
  if (option === SAFE_DECISION) {
    return shown.esc ? "esc" : undefined;
  }
  return shown.digits ? APPROVAL_SHORTCUT_DIGITS[option] : undefined;
}

export function approvalOptionsForRequest(request: TuiApprovalRequest): readonly TuiApprovalDecision[] {
  if (request.takeover?.kind === "browser_login_takeover") {
    return BROWSER_LOGIN_OPTS;
  }
  if (request.allowedDecisions !== undefined) {
    const allowed = new Set(request.allowedDecisions);
    const options = ALL_OPTS.filter((decision) => allowed.has(decision));
    return options.length > 0 ? options : ["deny"];
  }
  return request.allowPermanent === false ? OPTS_NO_ALWAYS : ALL_OPTS;
}

/** What Esc chooses. */
const SAFE_DECISION: TuiApprovalDecision = "deny";
export { SAFE_DECISION as APPROVAL_SAFE_DECISION };

/** The choice a card opens on (`approval-default-tier.ts`): the first yes where it can be taken back, else `deny`. */
export function approvalOpeningIndex(opts: readonly TuiApprovalDecision[], request: ApprovalTierInput): number {
  const tiered = opts.indexOf(approvalEnterDefault(request));
  return tiered >= 0 ? tiered : Math.max(0, opts.indexOf(SAFE_DECISION));
}

/** What an Enter does with the text that stands on a card. */
export type ApprovalWords =
  | { readonly kind: "yes" | "no" }
  /** The text goes on with a message that was begun before the card, or is a command: it is no answer. */
  | { readonly kind: "message" }
  /** A yes in other words than the card knows. Nothing runs and nothing is refused: the card names its keys. */
  | { readonly kind: "agrees" }
  /** A single sign, the name of a choice that has its own key, or a yes with a slip in it ("yse"). */
  | { readonly kind: "none"; readonly digit?: string }
  /** A no, and Omega reads the text. */
  | { readonly kind: "wish" };

/** `draft` is what stands in the message line under the card. */
export function approvalWords(line: string, draft: string): ApprovalWords {
  const text = line.trim();
  if (/^[/!]/u.test(text)) return { kind: "message" };
  const answer = answerInWords(text);
  if (answer !== undefined) return { kind: answer };
  if (saysNo(text)) return { kind: "no" };
  // Every other text goes on with a message that was begun before the card.
  if (draft.trim().length > 0) return { kind: "message" };
  if (soundsLikeYes(text)) return { kind: "agrees" };
  const digit = Object.hasOwn(APPROVAL_SHORTCUT_DIGITS, text.toLowerCase()) ? APPROVAL_SHORTCUT_DIGITS[text.toLowerCase() as TuiApprovalDecision] : undefined;
  if (digit !== undefined) return { kind: "none", digit };
  return { kind: saysSomething(text) && !couldBeYes(text) ? "wish" : "none" };
}

/**
 * Said at the moment a key arrives that still waits to be alone, so that nobody thinks the card is dead. `enterNow`: false
 * while a message waits in the box, because Enter does not answer at once then.
 */
export const keyArrivedNotice = (key: string, does: string, columns = 80, enterNow = true): string =>
  columns < 60
    ? `${key}: ${does} · ${enterNow ? "⏎ now · " : ""}other key: back`
    : `${key}: ${does} · counts in a moment${enterNow ? ", with Enter at once" : ""} · any other key takes it back`;

/** Said when Enter came behind an answer while a message waits: a second one gives the answer. */
export const enterAgainNotice = (does: string): string => `Enter again: ${does} · or write on, and it goes into your message`;

/**
 * The same for the own question of a form or a list (`consentShortcutsArmed`): the key came too early, or it is held down.
 * The next press of it counts.
 */
export function notYet(key: string, shownMs: number): string {
  nextPressCounts();
  return shownMs < CONSENT_SHORTCUT_ARM_MS
    ? keyNotUsedNotice(key, "new", "")
    : `${key} came again too soon: let go, wait a moment, then press it once`;
}

/**
 * Said about a digit of somebody who was writing a message: it does not answer alone, and `way` is how it is given after all.
 * `inMessage`: it went on in that message.
 */
export const youWereTyping = (key: string, way: string, inMessage = false): string =>
  inMessage ? `${key} went into your message. ${way}` : `You were typing. ${way}`;

/** How the row `steps` below the marked one is chosen: a row that was chosen by an arrow is meant for the card. */
export const arrowWay = (steps: number): string => {
  if (steps === 0) return "Backspace, then Enter";
  const times = Math.abs(steps);
  return `arrow ${steps > 0 ? "down" : "up"}${times === 1 ? "" : ` ${times} times`}, then Enter`;
};

/** What the card says about a key that it did not use. `keys` names the keys that answer it. */
export function keyNotUsedNotice(key: string, why: KeyNotUsed, keys: string): string {
  const it = key.length > 0 ? key : "the key";
  switch (why) {
    case "new":
      return `too early, this had only just opened: press ${it} again`;
    case "pause": // an arrow first: behind one that did not count, Enter chooses nothing either
      return "That was too fast. Wait a second, then Up or Down, then Enter.";
    case "stop":
      return `${it} was typed while the chat was stopped: press it again`;
    case "arrow":
      return "the arrow came too early and moved nothing: press it again, then Enter";
    case "side":
      return "left and right choose nothing while your message waits: use up and down";
    case "held":
      return `${it} is held down or came too fast: let go, wait a moment, then press it once`;
    case "pasted":
      return `that counted as a part of your paste and chose nothing: press ${it} again`;
    case "typing":
      return `your message is kept${key === ENTER_KEY ? ", not sent" : ""} · ${keys}`;
    case "alt":
      return `${it} is no answer · ${keys}`;
    case "text":
      return "Enter answers with what you typed · Backspace deletes it";
  }
}
