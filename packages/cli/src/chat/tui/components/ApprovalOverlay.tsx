import { saysOnlyNow } from "../../answer-words.js";
import { drawnApprovalText, drawnInOneLine, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import type { K1SemanticIdentity, K1DisplayEnvelope } from "../../decision-surface-envelope.js";
import { APPROVAL_HIDES_PART, countAddedRedactionSpans, formatApprovalMaskedNotice, APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, redactApprovalTextWithCount, sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { Box, Text, useInput, useStdout } from "ink";
import { useApprovalAutoDeny } from "./useApprovalAutoDeny.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TuiApprovalDecision, TuiApprovalDenyCause, TuiApprovalRequest, WithTheme } from "../types.js";
import { approvalFactorSuffix } from "../../approval-risk-gloss.js";
import { ENTER_KEY, LoneEnter, QUESTION_NEW_MS, QUESTION_OVER_WINDOW_MS, QuestionKeys, type QuestionInput } from "../consent-gesture.js";
import {
  APPROVAL_SAFE_DECISION as SAFE_DECISION,
  APPROVAL_SHORTCUT_DIGITS,
  APPROVAL_TELL_KEY,
  approvalDigitDecision,
  approvalOpeningIndex,
  approvalOptionKey,
  approvalOptionsForRequest,
  approvalWords,
  arrowWay,
  enterAgainNotice,
  keyArrivedNotice,
  keyNotUsedNotice,
  normalizeTellInsteadReason,
  PERSISTED_DECISIONS,
  youWereTyping
} from "./approval-keys.js";
import { ApprovalWaitingBanner } from "./ApprovalWaitingBanner.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { approvalNeedsCare, isEditsFirst } from "./approval-default-tier.js"; import { yesToGit } from "../../git-work-card.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { coveredPagerKey } from "./approval-covered-pager.js";
import {
  approvalBodyLabel, approvalDetailLabel, approvalCardKind, approvalCellWidth, approvalTypedRow,
  approvalHeadline, approvalHeadlineIn, approvalTaskOnly, approvalKindGloss, approvalYesGloss, approvalYesLabel, approvalYesLines,
  approvalOptionLabel, approvalTip,
  layoutDetailRows,
  releaseApprovalRows,
  shownCommandBytes,
  wrapWords,
  wrapApprovalPaint as wrapApprovalText,
  type ApprovalDetailRow,
  type ApprovalDetailTone
} from "./approval-card-text.js";
import {
  APPROVAL_FULL_VIEW_HINT,
  APPROVAL_REVIEW_REQUIRED_HINT,
  APPROVAL_UNREVIEWABLE_HINT,
  APPROVAL_WINDOW_TOO_SMALL,
  approvalCardRowBudget,
  approvalFooterHint,
  approvalTightFooterHint,
  planApprovalCard,
  wrappedRows
} from "./approval-card-layout.js";
import { omegaCommandTruncation } from "@omega/core";

// The choices and their keys live in approval-keys.ts; the public names stay importable from here.
export {
  APPROVAL_PERMISSION_RANK,
  APPROVAL_SHORTCUT_DIGITS,
  APPROVAL_TELL_KEY,
  PERSISTED_DECISIONS,
  approvalOpeningIndex,
  approvalOptionKey,
  approvalOptionsForRequest,
  approvalPrimaryChoicesSummary,
  approvalWords,
  isTellInsteadKey,
  normalizeTellInsteadReason
} from "./approval-keys.js";
export {
  APPROVAL_DENY_TIER_FACTORS,
  approvalEnterDefault,
  approvalEnterDefaultReason,
  type ApprovalEnterDefault
} from "./approval-default-tier.js";

const LABELS: Record<TuiApprovalDecision, string> = {
  once: "once",
  session: "session",
  always: "always",
  deny: "deny"
};

/** Plain-language gloss per option (Y2 — the menu was reported confusing). Shown for the highlighted
 *  option. "session" and "always" MUST describe different grants — they used to read identically.
 *  Exported so the copy contract is testable without driving Ink stdin. */
export const APPROVAL_OPTION_GLOSS: Record<TuiApprovalDecision, string> = {
  once: "run it just this time",
  session: "run it, and allow this exact command until you close Omega",
  // W1-05: "always" is durable for real — a hash-chained rule at .omega/approval-rules.json. It only
  // skips the prompt (sandbox denylist / destructive-shape escalation / plan mode still apply).
  // GATE-CT-011 — the two-Enter cost is announced ON THE ROW, so it is read while choosing rather
  // than discovered after pressing Enter. Rule 8 itself is unchanged: this grant is the only one that
  // outlives the run, and it is the only one that asks twice.
  always: "run it, and always allow this exact command in this project from now on — takes two Enters, because this grant is saved (HMAC-signed · /permissions rules to revoke · sandbox still applies)",
  deny: "don't run it (Esc)"
};

/** The "always" gloss in a folder that is not trusted, where a saved answer does not stop the next question. */
export const APPROVAL_ALWAYS_NEEDS_TRUST_GLOSS = "run it, and save this answer; this folder is not trusted, so Omega can ask again, in this chat too, and \"/trust\" makes it last — takes two Enters, because this grant is saved (/permissions rules to revoke · sandbox still applies)";

/** The "session" gloss of a command there. */
export const APPROVAL_SESSION_NEEDS_TRUST_GLOSS = "run it; this folder is not trusted, so Omega can ask again in this chat, and \"/trust\" makes this answer hold until you close Omega";

/** Max command preview rows before we collapse the tail into a "+N more" line. */
const PREVIEW_LINES = 12;

/** Below this many rows to read in, the full view goes without its frame and headline. */
const FULL_VIEW_ROWS = 5;

/**
 * How long this card has been parked. Prefers `requestedAt` (stamped when the gate raised the
 * request) so a card that sat behind another still tells the truth; falls back to mount time when
 * the source omitted a stamp. Never negative.
 */
export function approvalWaitMs(requestedAt: string | undefined, nowMs: number, mountedAtMs: number): number {
  const parsed = requestedAt !== undefined && requestedAt.length > 0 ? Date.parse(requestedAt) : Number.NaN;
  const start = Number.isFinite(parsed) ? parsed : mountedAtMs;
  return Math.max(0, nowMs - start);
}

/**
 * Dim wait copy for the overlay. Hidden under 1s so a card that just appeared does not shout
 * "waiting 0s". The clock is metadata, never the headline — a ticking warn-color timer would
 * pressure a faster grant.
 */
export function formatApprovalWait(elapsedMs: number): string | undefined {
  const sec = Math.floor(Math.max(0, elapsedMs) / 1000);
  if (sec < 1) {
    return undefined;
  }
  if (sec < 60) {
    return `waiting ${sec}s`;
  }
  const minutes = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (minutes < 60) {
    return `waiting ${minutes}m ${String(remSec).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) {
    return `waiting ${hours}h ${String(remMin).padStart(2, "0")}m`;
  }
  return `waiting ${Math.floor(hours / 24)}d`;
}

/**
 * The auto-deny bound for an UNATTENDED session — opt-in, never the interactive default.
 *
 * BLOCKER 4 made every card auto-deny after 120s, because a `pwd` approval had sat for 3m45s with the
 * turn frozen behind it. But the freeze was the real defect (the `shell` tool gated `pwd`; fixed in the
 * gate), and a clock on a PERSON's decision turned out to be the wrong cure: F5, measured with
 * gpt-6-luna — a user who stepped away came back to "⏱ auto-denied after timeout — nothing ran", the
 * agent had carried on without the work, and the only way back was to re-ask. Codex and Claude Code
 * wait for the person; so does Omega now. An interactive card waits indefinitely, pings the terminal
 * when it opens (`notifyRouter({kind:"approval"})` in the live controller: bell, desktop notification,
 * "● Omega — action required" title) and shows how long it has been waiting.
 *
 * A session nobody is watching — a benchmark driver, the PTY sweep — still needs a bound, or a driver
 * that relied on the old 120s default hangs on a card instead of failing closed. It gets one two ways:
 * explicitly, `OMEGA_TUI_APPROVAL_TIMEOUT_MS=<ms>`, or by carrying one of the unattended markers the
 * drivers already set ({@link APPROVAL_UNATTENDED_ENV_MARKERS}), which arms this constant. See
 * {@link approvalTimeoutFromEnv}. On timeout the SAFE outcome fires (deny) through the same
 * {@link ApprovalOverlayProps.onDecide} a keypress uses (rule 4 — Esc's outcome, never a grant).
 */
export const APPROVAL_TIMEOUT_MS = 120_000;

/** The env switch that sets the unattended auto-deny bound in ms. `0` turns it off, even for a marked run. */
export const APPROVAL_TIMEOUT_ENV = "OMEGA_TUI_APPROVAL_TIMEOUT_MS";

/**
 * Env vars (value `1`) that mark a run nobody is watching, and so arm {@link APPROVAL_TIMEOUT_MS}
 * without an explicit bound: `OMEGA_TUI_UNATTENDED` (the documented switch for any driver), and the two
 * the existing drivers already set — `OMEGA_TUI_SIM_HARD_ISOLATION` (the real-provider PTY harness:
 * `scripts/tui-e2e/drive.py`, `bench/harnesses/tui-real-simulation/pty-harness/model-isolation.mjs`) and
 * `OMEGA_BENCH_SOCIETY` (the benchmark society lane).
 */
export const APPROVAL_UNATTENDED_ENV_MARKERS: readonly string[] = [
  "OMEGA_TUI_UNATTENDED",
  "OMEGA_TUI_SIM_HARD_ISOLATION",
  "OMEGA_BENCH_SOCIETY"
];

/**
 * The auto-deny bound this session asked for, or `undefined` (wait indefinitely — the interactive
 * default).
 *  - An explicit positive whole number of ms wins; an explicit `0` turns the bound off.
 *  - Otherwise an unattended marker arms {@link APPROVAL_TIMEOUT_MS}.
 *  - Anything else (unset, a typo) is ignored rather than guessed at: in an interactive session a typo
 *    must never make a security prompt fire on its own.
 */
export function approvalTimeoutFromEnv(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[APPROVAL_TIMEOUT_ENV]?.trim();
  if (raw !== undefined && /^\d+$/u.test(raw)) {
    const ms = Number(raw);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  const unattended = APPROVAL_UNATTENDED_ENV_MARKERS.some((name) => env[name]?.trim() === "1");
  return unattended ? APPROVAL_TIMEOUT_MS : undefined;
}

/**
 * The least time an armed card is ON SCREEN before the unattended auto-deny may fire. The deadline is
 * measured from `requestedAt`, which keeps a queue of cards from multiplying the wait — but a card that
 * sat behind another card, the setup wizard or a secret prompt could then be denied the instant it
 * appeared, before anyone could read it. Capped at the bound itself, so a short test bound is unchanged.
 */
export const APPROVAL_REVEAL_GRACE_MS = 15_000;

/**
 * Ms until the unattended auto-deny fires: the deadline from `requestedAt`, but never sooner than
 * {@link APPROVAL_REVEAL_GRACE_MS} after the card appeared. Pure; the timer and the countdown share it.
 */
export function approvalAutoDenyRemainingMs(elapsedMs: number, shownMs: number, timeoutMs: number): number {
  const byDeadline = approvalTimeoutRemainingMs(elapsedMs, timeoutMs);
  const byReveal = Math.min(timeoutMs, APPROVAL_REVEAL_GRACE_MS) - Math.max(0, shownMs);
  return Math.max(0, byDeadline, byReveal);
}

/** Ms remaining until the auto-deny fires, floored at 0. Pure so the countdown is unit-testable. */
export function approvalTimeoutRemainingMs(elapsedMs: number, timeoutMs: number): number {
  return Math.max(0, timeoutMs - Math.max(0, elapsedMs));
}

/** `true` once the elapsed wait has reached (or passed) the timeout. */
export function approvalTimedOut(elapsedMs: number, timeoutMs: number): boolean {
  return elapsedMs >= timeoutMs;
}

/**
 * The wait line's countdown suffix, e.g. `"auto-deny in 45s"`. Shares {@link formatApprovalWait}'s
 * sec/min shape so the two read as one clock, not two competing ones.
 */
export function formatApprovalCountdown(remainingMs: number): string {
  const sec = Math.max(0, Math.ceil(remainingMs / 1000));
  if (sec < 60) {
    return `auto-deny in ${sec}s`;
  }
  const minutes = Math.floor(sec / 60);
  const remSec = sec % 60;
  return `auto-deny in ${minutes}m ${String(remSec).padStart(2, "0")}s`;
}

/**
 * Queue copy for the ONE visible card. The overlay never renders a second command; this is how
 * the operator learns the rest are waiting their turn.
 */
export function approvalQueueLabel(pendingCount: number): string | undefined {
  if (!Number.isFinite(pendingCount) || pendingCount <= 1) {
    return undefined;
  }
  const rest = pendingCount - 1;
  return rest === 1
    ? `1 of ${pendingCount} · next waits`
    : `1 of ${pendingCount} · ${rest} wait`;
}

export interface ApprovalOverlayProps extends WithTheme {
  readonly request: TuiApprovalRequest;
  /** Who asks, in words, when it is a helper of a team. Shown in place of the origin; nothing else reads it. */
  readonly askedBy?: string | undefined;
  /**
   * The card decided. `cause` is set only for a deny the person did not choose: the auto-deny timer
   * (`timed_out`), or Ctrl-C with no `onInterrupt` host (`interrupted`). Absent ⇒ the person's choice. `words` are what the
   * person wrote in place of a yes.
   */
  readonly onDecide: (decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string) => void;
  /** Terminal width hint; used to wrap the command preview. */
  readonly columns?: number;
  /** Terminal height hint; used to keep the panel usable in compact terminals. */
  readonly rows?: number;
  readonly pendingCount?: number;
  /** Other approvals parked behind this card. File edits can be reviewed together with `v` before choosing this card. */
  readonly pendingRequests?: readonly TuiApprovalRequest[];
  readonly submitting?: boolean;
  readonly error?: string;
  readonly errorIdentity?: K1SemanticIdentity;
  readonly errorDisplay?: K1DisplayEnvelope;
  /**
   * Text for the message line under the card: what was being typed when the card came, and what was pasted.
   * `onStrayErase` is Backspace in it, and `draft` reads what stands there now.
   */
  readonly onStrayInput?: (text: string) => void;
  readonly onStrayErase?: () => void;
  readonly draft?: () => string;
  /** The person said no and wrote what they want. The no goes out by `onDecide`. Absent: the text goes to `onStrayInput`. */
  readonly onWish?: (text: string) => void;
  /** W2-12 — motion level; `off` freezes the wait clock. Default: full. */
  readonly motion?: MotionLevel;
  /**
   * F5 — ms until an UNATTENDED card auto-denies. Omitted (the interactive default) ⇒ no auto-deny and
   * no countdown: the card waits for the person. The host passes {@link approvalTimeoutFromEnv}'s value
   * when the session opted in. Browser sign-in takeover never arms it regardless.
   */
  readonly timeoutMs?: number;
  /**
   * Fires when the auto-deny TIMER decides (never on a keypress). With `/motion off` the countdown
   * freezes, so the deny used to land with no visible cause; the host uses this to print a transcript
   * receipt ("auto-denied after timeout") that does not ride the motion tick.
   */
  readonly onAutoDeny?: () => void;
  /**
   * Ctrl-C at the card: deny it and stop the turn. Fires while a decision is SUBMITTING too — that is
   * the escape when the controller never acknowledges (measured: a stalled remote `resolveApproval`
   * left the card reading "Submitting once..." with every key, Esc and Ctrl-C included, dead). Absent ⇒
   * Ctrl-C denies like Esc.
   */
  readonly onInterrupt?: () => void;
  /**
   * Ctrl+S while a turn runs: send what was written to that turn. The host answers the questions of the turn with no then, and no
   * others. Without it the key does nothing here.
   */
  readonly onSteer?: () => void;
  /**
   * Esc while a decision is SUBMITTING: stop waiting for the acknowledgement and hand the card back
   * (the host shows the failure copy, so Esc again denies and any option can be retried).
   */
  readonly onAbandonSubmit?: () => void;
  /**
   * The card came up over another window of Omega (a list, the pager), whose keys are the same keys. It takes keys
   * only after a longer moment ({@link QUESTION_OVER_WINDOW_MS}). Default false.
   */
  readonly preempted?: boolean;
  /** The Ctrl-T transcript is open under this card: its letters are no answer and no text (`approval-covered-pager.ts`). */
  readonly coversPager?: boolean;
  /** Scrolls the chat above the card, where it stands on a screen of its own. */
  readonly pageChat?: (direction: "up" | "down") => void;
  /** The pager's `q` reached this card: close the pager underneath (the card stays). */
  readonly onClosePager?: () => void;
  /**
   * Draft-safe waiting mode (Claude Code 2.1.339): when true, renders the polite non-stealing
   * {@link ApprovalWaitingBanner} and releases stdin focus so composer typing is never hijacked
   * into `y`/`n`/`1`/`2` approval shortcuts.
   */
  readonly hasComposerDraft?: boolean;
  /** Optional shortcut label advertised in the draft-safe waiting banner (default `Ctrl+S`). */
  readonly draftStashShortcut?: string;
  /** Hermes `t` Tell-instead callback invoked alongside `onDecide("deny", undefined, reason)`. */
  readonly onTellInstead?: (reason: string) => void;
}

/** An SGR mouse report after Ink has stripped its ESC: `[<button;col;row` then `M` (press) or `m`. */
const NAKED_SGR_MOUSE_REPORT = /\[<\d+;\d+;\d+[Mm]/gu;

/** Said while the person still types the message they had begun. */
const TYPING_ON = "your message goes on below · this waits until you pause";
/** Said for {@link NO_WAITS_MS} after an Enter on a "no" that the card itself had marked. */
/** Said to "yes, please" or "sure", which are neither a yes nor a no. */
const PRESS_A_KEY = "Press 1 to allow, Esc for no · your words are kept for your message";
const SAID_NO = "you said no, and it has not run · press 1 to allow it after all, Enter to go on";

/**
 * The card that asks before a tool runs. All of the command can be read before it is allowed. Which key counts and
 * when is the same for every question of Omega: `consent-gesture.ts`. Which choice Enter takes: `approval-default-tier.ts`.
 */
export function ApprovalOverlay({
  theme,
  request: asked,
  askedBy,
  onDecide,
  columns = 80,
  rows = 30,
  pendingCount = 1,
  pendingRequests = [],
  submitting = false,
  error,
  onStrayInput,
  onStrayErase,
  draft,
  onWish,
  motion = DEFAULT_MOTION_LEVEL,
  timeoutMs,
  onAutoDeny,
  onInterrupt,
  onSteer,
  onAbandonSubmit,
  preempted = false,
  coversPager = false,
  pageChat,
  onClosePager,
  hasComposerDraft = false,
  draftStashShortcut,
  onTellInstead
}: ApprovalOverlayProps) {
  const { paintPending } = useStdout();
  const roles = rolesOf(theme);
  const { hasSurfaces } = roles;
  const request = useMemo(() => asShown(asked), [asked]);
  const browserLoginTakeover = request.takeover?.kind === "browser_login_takeover";
  const notShownAtAll = linesNotShownAtAll(request);
  const panelWidth = Math.max(1, Math.floor(columns || 1));
  const cardKind = approvalCardKind(browserLoginTakeover ? undefined : request.kind, request.allowedDecisions);
  /** Drawn as one question with its choices below each other. A script and a sign-in page keep cards of their own. */
  const isQuestion = !browserLoginTakeover && cardKind !== "orchestration-script" && cardKind !== "orchestration-script-refusal";
  // What the card cannot show to its end is allowed one time only.
  const offered = approvalOptionsForRequest(request).filter((option) => option === "once" || option === SAFE_DECISION || (notShownAtAll === 0 && !(option === "always" && typesIntoPage(request.yes))));
  const chatFirst = request.yes?.chatFirst === true && offered.includes("session");
  /** A change to a file: there it is also the marked line, and the plain yes stands right behind it. */
  const editsFirst = chatFirst && isEditsFirst(request);
  const opts = isQuestion ? (editsFirst ? EDITS_FIRST_ORDER : chatFirst ? CHAT_FIRST_ORDER : request.yes?.onlySome !== undefined ? SOME_SECOND_ORDER : QUESTION_ORDER).filter((option) => offered.includes(option)) : offered;
  /** Where the answer for the chat stands first, 1 marks that line, as 2 does, and 3 the plain yes. No digit answers there by itself. */
  const digitChoice = (digit: string): TuiApprovalDecision | undefined =>
    chatLeads() && digit === "1" ? "session" : chatLeads() && digit === "3" ? "once" : approvalDigitDecision(digit, opts);
  /** The beginning of a change stands on the closed card, and the plain yes to it counts. */
  const isBeginning = useRef(false);
  /** The answer for the chat is the first line now: below the beginning of a change it is the plain yes, with the keys of every card. */
  const chatLeads = (): boolean => chatFirst && !isBeginning.current;
  const isEdit = cardKind === "file_edit";
  const pendingFileEdits = pendingRequests.filter((pending) => approvalCardKind(pending.kind, pending.allowedDecisions) === "file_edit");
  const otherPendingFileEdits = pendingFileEdits.filter((pending) => pending.id !== request.id);
  // Several tool calls can already be waiting on the same turn. Keep their writes held, but offer an
  // explicit aggregate review so the operator can see the change set before answering the first card.
  const transactionViewAvailable = isEdit && otherPendingFileEdits.length > 0;
  const factor = request.factor ?? request.risk;
  // Once per question, not once per redraw: a request can be a megabyte long, and the clock redraws the card all the time.
  const hidden = useMemo(() => request.hasHiddenControlCharacters === true || hasHiddenApprovalText([
    request.command, request.origin, request.detail, request.risk, request.factor, request.kind, request.takeover?.loginUrl, error, request.yes?.shows
  ]) || hasHiddenApprovalText(request.takeover?.loginUrl, true)
    || [request.command, request.origin, request.executionTarget, request.detail, request.yes?.fields, error].some((text) => text !== undefined && hasUnseenText(text)), [request, error]);
  // Only layout/rendering consumes this projection; choices and callbacks keep request.
  const { displayRequest, originRedacted, maskedSpanCount, hidesPart } = useMemo(() => {
    const commandSanitized = sanitizeApprovalText(request.kind === "orchestration" && request.yes !== undefined ? approvalTaskOnly(request.command) : request.command);
    const detailSanitized = request.detail !== undefined ? sanitizeApprovalText(request.detail) : undefined;
    const shouldRedactUnscreened = request.maskedSpanCount === undefined && request.kind !== "orchestration-script";
    const originSanitized = request.origin !== undefined ? sanitizeApprovalText(request.origin) : undefined;
    const commandRedacted = shouldRedactUnscreened ? redactForCard(commandSanitized) : { text: commandSanitized, maskedSpans: 0, hidesPart: false };
    const detailRedacted = detailSanitized === undefined
      ? undefined
      : shouldRedactUnscreened ? redactForCard(detailSanitized, request.kind !== "file_edit") : { text: detailSanitized, maskedSpans: 0, hidesPart: false };
    const originRedacted = originSanitized === undefined
      ? undefined
      : shouldRedactUnscreened ? redactForCard(originSanitized) : { text: originSanitized, maskedSpans: 0, hidesPart: false };
    const k1RedactedSpans = request.decisionDisplay?.fields.reduce((total, field) => {
      if (field.redactions.length === 0) return total;
      const added = field.redactions.reduce((sum, redaction) => sum + Math.max(1, countAddedRedactionSpans(field.original, redaction.replacement)), 0);
      return total + added;
    }, 0) ?? 0;
    const fieldsRedacted = request.yes?.fields === undefined ? undefined : redactForCard(sanitizeApprovalText(request.yes.fields));
    const hidesPart = [commandRedacted, detailRedacted, originRedacted, fieldsRedacted].some((one) => one?.hidesPart === true) || request.hidesPart === true
      // The sentence of the card masks the command once more, also one that has been masked on its way here.
      || (request.kind !== "orchestration-script" && [commandSanitized, drawnApprovalText(commandSanitized)].some((text) => redactForCard(text).hidesPart));
    const maskedSpanCount = Math.max(
      request.maskedSpanCount ?? 0,
      k1RedactedSpans,
      commandRedacted.maskedSpans + (detailRedacted?.maskedSpans ?? 0) + (originRedacted?.maskedSpans ?? 0)
        + (fieldsRedacted?.maskedSpans ?? 0)
    );
    const displayRequest = {
      ...request,
      command: drawnApprovalText(commandRedacted.text),
      ...(detailRedacted !== undefined ? { detail: drawnApprovalText(detailRedacted.text) } : {})
    };
    return { displayRequest, originRedacted, maskedSpanCount, hidesPart };
  }, [request]);
  const destination = browserLoginTakeover ? browserLoginDestination(request.takeover?.loginUrl) : undefined;
  const takeoverBody = [
    { text: "Omega is paused while you sign in directly in the managed browser.", tone: "main" as const },
    { text: "After you finish, choose resume. Credentials stay out of this terminal.", tone: "muted" as const },
    ...(destination !== undefined ? [{ text: `sign-in page · ${destination}`, tone: "label" as const }] : [])
  ];
  const queueLabel = approvalQueueLabel(pendingCount);
  const moreWait = pendingCount > 1 ? `${pendingCount - 1} more question${pendingCount === 2 ? " waits" : "s wait"}` : "";
  const transactionLabel = transactionViewAvailable
    ? `review all ${pendingFileEdits.length} pending file changes · press v`
    : undefined;
  // A kind the headline already states is not repeated as a meta line.
  const kindBit = browserLoginTakeover || cardKind !== "command" || request.yes !== undefined ? undefined : request.kind;
  // Provenance is persistent chrome, not command bytes or a collapsible detail preview.
  // The same sanitized line is measured and painted in every card tier and pager page.
  const originLine = askedBy !== undefined ? `from · ${askedBy}` : originRedacted === undefined || request.origin === "foreground" ? undefined : `from · ${drawnApprovalText(originRedacted.text)}`;
  /** The chat the person sits at asks itself (live-controller.ts): the one origin a card without room leaves out. */
  const ownChat = request.origin === "foreground";
  const executionTargetLine = request.executionTarget === undefined
    ? undefined
    : `on remote workspace ${drawnApprovalText(sanitizeApprovalText(request.executionTarget))}`;
  // Names of the project stand in these lines, so they are shown like the command: hidden characters as codes, secrets masked.
  const yes = browserLoginTakeover ? undefined : request.yes;
  const noWord = yes === undefined ? "deny" : "no";
  const yesLines = yes === undefined ? [] : approvalYesLines(yes).map((line) => drawnApprovalText(redactApprovalTextWithCount(sanitizeApprovalText(line)).text));
  const trustBit = request.askedForLackOfTrust === true ? whyWithoutTrust(request.factor) : undefined;
  const standingLines = (request.standing ?? []).map((line) => drawnApprovalText(sanitizeApprovalText(line)));
  const queueBits = [...standingLines, originLine, ...yesLines, trustBit, executionTargetLine, kindBit, queueLabel, transactionLabel].filter((value): value is string => typeof value === "string" && value.length > 0);
  const drawnBits = (bits: readonly (string | undefined)[]): string[] => bits.flatMap((bit) => bit === undefined || bit === "" ? [] : [drawnApprovalText(sanitizeApprovalText(bit))]);
  let truncation: ReturnType<typeof omegaCommandTruncation>;
  // A `small` card counts the lines it has no room for, and no yes is taken before `v` has shown them: its choices do not say it again.
  const labelOf = (option: TuiApprovalDecision, size: "whole" | "brief" | "short" | "small" = "whole"): string => browserLoginTakeover && option === "once"
    ? "resume"
    : `${yes !== undefined ? drawnApprovalText(sanitizeApprovalText(approvalYesLabel(option, yes, size === "small" ? "brief" : size))) : approvalOptionLabel(cardKind, option) ?? LABELS[option]}${truncation !== undefined && option !== SAFE_DECISION && size !== "small" ? " · runs full command" : ""}`;
  const headline = yes !== undefined ? { full: approvalHeadlineIn(cardKind, yes), short: approvalHeadlineIn(cardKind, yes) } : {
    full: `${browserLoginTakeover ? "⚠ Sign in to continue" : approvalHeadline(cardKind)}${!browserLoginTakeover ? ` · ${approvalFactorSuffix(factor)}` : ""}`,
    short: `${browserLoginTakeover ? "⚠ Sign in to continue" : "Approval required"}${!browserLoginTakeover ? ` · ${approvalFactorSuffix(factor)}` : ""}`
  };
  const displayHeadline = { full: drawnApprovalText(sanitizeApprovalText(headline.full)), short: drawnApprovalText(sanitizeApprovalText(headline.short)) };
  /** What stands on the card, and the key that waits to be alone: the screen's copy of `keys`. */
  const [typed, setTyped] = useState<{ readonly line: string; readonly pressed?: string | undefined; readonly stands?: string | undefined; readonly again?: true }>({ line: "" });
  /** Fallback start for the wait clock when the request has no `requestedAt`. */
  const mountAtRef = useRef(Date.now());
  const mountedRequestRef = useRef(request.id);
  /** The question that this card was set up for. Until then its first drawing can still have the open page of the one before. */
  const setUpFor = useRef<string | undefined>(undefined);
  const [, readyNow] = useState(0);
  const question = useMemo(
    () => JSON.stringify([request.id, request.kind, request.command, request.detail, request.origin, request.executionTarget, request.standing]),
    [request]
  );
  const clock = usePromptClock(question);
  // What the card laid out can be megabytes: a card that closes, or makes room for the next one, lets go of it.
  useEffect(() => releaseApprovalRows, [request.id]);
  // The window underneath can close while the card stands (the pager's `q`); the keys on their way are still aimed at it.
  const newFor = useRef(QUESTION_NEW_MS);
  if (preempted) { newFor.current = QUESTION_OVER_WINDOW_MS; }
  const ready = (): boolean => clock.shownMs() >= newFor.current;
  const takesKeys = mountedRequestRef.current === request.id && !submitting && ready() && !clock.typing();
  const digitsWork = takesKeys && typed.line.trim().length === 0;
  const [reviewAllowed, setReviewAllowed] = useState(true);
  /** The text that was read to its end, word for word. Nothing says that of a card in its first drawing. */
  const [readText, setReadText] = useState<string | undefined>(undefined);
  const isScriptCard = cardKind === "orchestration-script";
  const goesOut = request.factor === "trifecta_egress";
  /** The choice that the card marks itself. */
  const ownMark: TuiApprovalDecision = isQuestion && (hidden || hidesPart) ? SAFE_DECISION : opts[approvalOpeningIndex(opts, request)] ?? SAFE_DECISION;
  /**
   * All of a text was on the terminal before a yes to it stands there. Only a change that `/undo` takes back, to a file
   * that no program loads by itself, can be allowed before that: its yes says how much was not seen.
   */
  const readsToTheEnd = !isEdit || goesOut || (ownMark !== "once" && !(editsFirst && ownMark === "session") && yes?.files === undefined) || yes === undefined || yes.loadedAlone === true;
  const tipText = browserLoginTakeover
    ? undefined
    : !reviewAllowed && !isScriptCard ? undefined : yes !== undefined ? undefined : approvalTip(cardKind, opts.includes("always"), digitsWork && reviewAllowed && opts.includes("session"));
  const pillOf = (opt: TuiApprovalDecision, shown: { readonly digits: boolean; readonly esc: boolean }, size: "whole" | "brief" | "small" = "whole"): string => {
    const optionKey = approvalOptionKey(opt, shown);
    return optionKey !== undefined ? ` ${optionKey} ${labelOf(opt, size)} ` : ` ${labelOf(opt, size)} `;
  };
  const needsTrustGloss = (option: TuiApprovalDecision): string | undefined => request.permanentNeedsTrust !== true ? undefined
    : option === "always" ? APPROVAL_ALWAYS_NEEDS_TRUST_GLOSS : option === "session" && cardKind === "command" ? APPROVAL_SESSION_NEEDS_TRUST_GLOSS : undefined;
  const glossOf = (option: TuiApprovalDecision): string => browserLoginTakeover && option === "once"
    ? "resume: continue only after you completed the browser sign-in"
    : yes !== undefined ? `${truncation !== undefined && option !== SAFE_DECISION ? `runs the full ${truncation.totalBytes.toLocaleString("en-US")}-byte command, the ${truncation.hiddenBytes.toLocaleString("en-US")} bytes not shown included · ` : ""}${drawnApprovalText(sanitizeApprovalText(approvalYesGloss(option, yes)))}`
    : `${labelOf(option)}: ${truncation !== undefined && option !== SAFE_DECISION ? `runs the full ${truncation.totalBytes.toLocaleString("en-US")}-byte command, the ${truncation.hiddenBytes.toLocaleString("en-US")} bytes not shown included · ` : ""}${needsTrustGloss(option) ?? approvalKindGloss(cardKind, option) ?? APPROVAL_OPTION_GLOSS[option]}`;
  // One display/chrome budget feeds both opening consent and the rendered card. In particular,
  // warning rows must never be present in one plan but absent from the other.
  const layoutInput = {
    request: displayRequest, columns: panelWidth, rows, takeover: browserLoginTakeover, takeoverBody,
    headline: displayHeadline, metaLines: queueBits.length, meta: drawnBits(queueBits),
    keptMeta: drawnBits([...standingLines, ownChat ? undefined : originLine, executionTargetLine]), readMeta: drawnBits([...yesLines, trustBit, kindBit]),
    ...(() => {
      const warningLines = [
        ...(hidden ? [APPROVAL_HIDDEN_TEXT_WARNING] : []),
        ...(maskedSpanCount > 0 ? [formatApprovalMaskedNotice(maskedSpanCount, hidesPart)] : [])
      ];
      return warningLines.length > 0 ? { warning: warningLines.join("\n") } : {};
    })(),
    ...(tipText !== undefined ? { tip: tipText } : {}),
    previewLines: PREVIEW_LINES
  };
  /** To read on is no answer: a card of several files that marks no yes marks that first, and "no" where nothing is left to read. */ const opensAt: QuestionLine = yes?.files !== undefined && ownMark === SAFE_DECISION ? "rest" : ownMark; const [sel, setSel] = useState<QuestionLine>(opensAt);
  /** The marked line, by its name: when other lines come, the mark is never on another choice. A ref, because two keys can come before the next render. */
  const selRef = useRef(sel);
  /** Where only the beginning of a change stands, the card itself marks no yes for more than this one. */
  const marks = (mark: QuestionLine): QuestionLine => mark === "session" && !chosenRef.current && isBeginning.current ? "once" : mark;
  /** The lines of the last drawing. */
  const linesRef = useRef<readonly QuestionLine[]>(opts);
  const markNow = (): QuestionLine => markedLine(marks(selRef.current), linesRef.current, ownMark, viewTopRef.current !== undefined && !readsToTheEnd);
  /** A yes that does not stand there yet, because its text was not read: its key shows the text. */
  const isUnread = (option: TuiApprovalDecision): boolean => option !== SAFE_DECISION && (linesRef.current.includes("rest") || isBeginning.current) && !linesRef.current.includes(option);
  /** The choices stand below each other without their digits. */
  const drawsLines = useRef(isQuestion);
  /**
   * There the second line is "No", so who counts the lines means that with a 2. The digit of a yes for more than this one time only
   * moves the mark, and an Enter chooses once the mark has stood there for a moment.
   */
  const onlyMarks = (option: TuiApprovalDecision): boolean => drawsLines.current && (chatLeads() || option !== "once") && option !== SAFE_DECISION && !isUnread(option) && awaitingRef.current !== option;
  const markedByDigit = useRef(false);
  /** The key that is read now is Shift+Tab, and it is no key of this question. */
  const isShiftTab = useRef(false);
  /** Such a digit waits to be alone, and the card draws the mark on its line already. An arrow that takes its place goes on from there. */
  const drawnByDigit = useRef<{ readonly waits?: QuestionLine; readonly gone?: QuestionLine }>({});
  /** The marked line in the last drawing, and since when. */
  const markStands = useRef<{ readonly line: QuestionLine; readonly at: number }>({ line: ownMark, at: 0 });
  const choiceText = (option: TuiApprovalDecision, short = false): string => drawnInOneLine(sanitizeApprovalText(questionChoice(option, yes, cardKind, short, chatFirst)));
  const whatEnterChooses = (option: TuiApprovalDecision): string => {
    const text = option === SAFE_DECISION ? "No" : choiceText(option); // its line says what it holds for, where there is room
    return `Enter: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  };
  /** In a closed card the choices came in the place of "Show the rest first" at this moment. */
  const changedAt = useRef(Number.NEGATIVE_INFINITY);
  /** The person marked it, and not the card. */
  const chosenRef = useRef(false);
  const decisionPending = useRef(false);
  /** The sentence that stands before the person first (`CardYes.noteFirst`), the one that has stood there, and its first row in the opened text that has not. */
  const noteFirstRef = useRef<string | undefined>(undefined);
  const noteRead = useRef<string | undefined>(undefined);
  const noteAt = useRef(0);
  const noteRowsSeen = useRef<{ readonly key: string; readonly rows: Set<number> }>({ key: "", rows: new Set() });
  /** The transcript pager is, or was for this card, underneath. */
  const pagerUnderRef = useRef(coversPager);
  if (coversPager) { pagerUnderRef.current = true; }
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  /** Hermes `t` Tell-instead inline rejection-with-steering input box state. */
  const [tellMode, setTellMode] = useState(false);
  const tellModeRef = useRef(false);
  const [tellText, setTellText] = useState("");
  const tellTextRef = useRef("");
  const setTellActive = (active: boolean): void => {
    tellModeRef.current = active;
    setTellMode(active);
    if (!active) {
      tellTextRef.current = "";
      setTellText("");
    }
  };
  /** A choice that is saved was asked for, and waits for its second key. */
  const awaitingRef = useRef<TuiApprovalDecision | undefined>(undefined);
  /** What went to the message line from here, for a host that does not say what stands there. */
  const gaveRef = useRef("");
  /** The no of an untouched Enter, which waits a moment for a `u`. */
  const saidNo = useRef<SaidNo>(undefined);
  saidNo.current ??= new SaidNo();
  /** What the keys do now. `keys` lives as long as the card and always asks the newest render. */
  const latest = useRef({ draftNow: (): string => "", begun: (): boolean => false, enterNewForMs: (): number => QUESTION_NEW_MS, asksAgain: (_text: string): boolean => false, needsCare: true, isKey: (_key: string): boolean => false, answers: (_key: string): boolean => false, onInput: (_input: QuestionInput): boolean => false, onStrayInput });
  const keysRef = useRef<QuestionKeys>(undefined);
  keysRef.current ??= new QuestionKeys({
    shownMs: clock.shownMs,
    newForMs: () => newFor.current,
    enterNewForMs: () => latest.current.enterNewForMs(),
    typing: clock.typing,
    writing: clock.writing,
    wroteOn: clock.wroteOn,
    typedOn: clock.typedOn,
    begun: () => latest.current.begun(),
    sinceSameKey: clock.sinceSameKey,
    asksAgain: (text) => latest.current.asksAgain(text),
    // At a card that needs care the key of the last answer waits longer, however long ago that was. A tapped digit is not
    // heard sooner there, and one in a message that is being typed stays text: nobody can take that yes back.
    answeredLast: lastAnsweringKey,
    needsCare: () => latest.current.needsCare,
    heardSooner: (key) => !latest.current.needsCare && latest.current.asksAgain(key),
    isKey: (key) => latest.current.isKey(key),
    answers: (key) => !latest.current.needsCare && latest.current.answers(key),
    on: (input) => latest.current.onInput(input)
  });
  const keys = keysRef.current;
  const [now, setNow] = useState(() => mountAtRef.current);
  /**
   * X06 — the first row of the whole command and diff while `v` has them open inside the card, else
   * undefined (the choice is shown). A ref, like {@link selRef}.
   */
  const [viewTop, setViewTop] = useState<number | undefined>(undefined);
  const viewTopRef = useRef<number | undefined>(undefined);
  const [viewScope, setViewScope] = useState<"request" | "transaction">("request");
  const viewScopeRef = useRef<"request" | "transaction">("request");
  /** Why a key did nothing in the full view. */
  const [viewNote, setViewNote] = useState<string | undefined>(undefined);
  /** Since when the lines below the opened text stand there. Another size of the window and a stop of the process begin it anew. */
  const openedAt = useRef<number | undefined>(undefined);
  /** They came in the place of "Show the next lines", and the person has not moved the mark since: a hand in its beat can still go on. */
  const cameLast = useRef(false);
  const movedSince = useRef(false);
  /** "Show the rest first" or "Show the next lines" stood there in the last drawing. */
  const hadRest = useRef(false);
  /** Since when. */
  const restCameAt = useRef(Number.NEGATIVE_INFINITY);
  /** How many rows of a new file stand on the closed card, from the first on, as in its whole text. */
  const rowsStood = useRef<Stood>({ in: "", count: 0, since: 0, before: 0 });
  /** The last key in the opened text. A yes there is a key of its own, never one of a row or one that is held down. */
  const viewKeyAt = useRef(Number.NEGATIVE_INFINITY);
  /** Written on each render: the card hides something `v` can show, and the full view's size. */
  const fullViewAvailableRef = useRef(false);
  const fullViewSizeRef = useRef<{ readonly total: number; readonly page: number; readonly unseen: () => number | undefined }>({ total: 0, page: 1, unseen: () => undefined });
  // Only committed on-screen rows count as reviewed, never a keypress or an unpainted scroll target.
  const editReviewRef = useRef<EditReview>(NO_REVIEW);
  /** The full view's page in the last drawn frame. */
  const drawnViewRef = useRef<{ readonly top: number; readonly rows: number } | undefined>(undefined);
  /** The key before was an arrow or a number, in the opened text. */
  const viewKeyChose = useRef(false);
  /** An Enter in the opened text that waits to be alone. */
  const [enterWaits] = useState(() => new LoneEnter());
  useEffect(() => enterWaits.drop, [enterWaits, request.id]);
  const warningVisibleRef = useRef(false);
  const paintFitsRef = useRef(false);

  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, onTick: () => setNow(Date.now()) }),
    [motion]
  );

  useEffect(() => {
    selRef.current = opensAt;
    setSel(opensAt);
    changedAt.current = Number.NEGATIVE_INFINITY;
    chosenRef.current = false;
    markedByDigit.current = false;
    decisionPending.current = false;
    pagerUnderRef.current = coversPager;
    newFor.current = preempted ? QUESTION_OVER_WINDOW_MS : QUESTION_NEW_MS;
    keys.clear();
    setTyped({ line: "" });
    // A second press of the key that answered the card before came while no card stood here: the person hears of it.
    const missed = missedAnswerKey();
    setRefusal(missed === undefined ? undefined : keyNotUsedNotice(missed, "new", ""));
    setTellActive(false);
    awaitingRef.current = undefined;
    gaveRef.current = "";
    mountedRequestRef.current = request.id;
    setUpFor.current = question;
    mountAtRef.current = Date.now();
    setNow(mountAtRef.current);
    viewTopRef.current = undefined;
    setViewTop(undefined);
    viewScopeRef.current = "request";
    setViewScope("request");
    openedAt.current = undefined;
    const no = saidNo.current;
    // The card can go without an answer from here. What was typed on it is not lost.
    return () => {
      no?.stop();
      const rest = keys.clear();
      if (rest.trim().length > 0) latest.current.onStrayInput?.(rest);
    };
    // Keyed on what is asked, not on the object: a new object that asks the same keeps the mark and the text, and
    // another command under the same card keeps neither.
  }, [question]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (takesKeys) return undefined;
    // The keys appear on the card when they work, also with motion off.
    const cancel = subscribeMotion({ level: "full", baseMs: 50, onTick: () => {
      if (!ready() || clock.typing()) return;
      cancel();
      setRefusal((said) => (said === TYPING_ON ? undefined : said));
      readyNow((revision) => revision + 1);
    } });
    return cancel;
  }, [question, takesKeys, viewTop]); // eslint-disable-line react-hooks/exhaustive-deps

  useApprovalAutoDeny({
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    browserLoginTakeover,
    canDeny: opts.includes(SAFE_DECISION),
    requestId: request.id,
    requestedAt: request.requestedAt,
    mountAtRef,
    decisionPending,
    onDeny: () => {
      // The clock decided, not a key — say so (the transcript receipt is the only visible trace when
      // /motion off has frozen the countdown). Then deny through the exact same path Esc uses.
      onAutoDeny?.();
      saidNo.current?.stop();
      endKeys();
      onDecide(SAFE_DECISION, "timed_out");
    }
  });

  // A FAILED submission re-opens the decision. `decisionPending` exists so the auto-deny timer and a
  // keystroke cannot both settle one card, and it is otherwise cleared only when a NEW request arrives.
  // But a submission that fails keeps the SAME request on screen, under copy that explicitly invites the
  // operator to "Choose again to retry." — so without this, the retry keystroke was swallowed by a latch
  // set during the attempt that failed, and the card became unanswerable. Measured: `resolveApproval` was
  // called once where the test (and the on-screen instruction) expect twice.
  useEffect(() => {
    if (error !== undefined && !submitting) {
      decisionPending.current = false;
      keys.reopen();
    }
  }, [error, submitting]);

  /** Ctrl-C at the card: deny it and stop the turn (see {@link ApprovalOverlayProps.onInterrupt}). */
  const interruptCard = (): void => {
    // Latch only when a deny actually goes out. A card that offers no deny is refused by the host
    // (or stopped with its turn), and a latch set for a refusal whose copy does not change — the
    // second Ctrl-C — was never cleared, which left every key at the card dead.
    decisionPending.current = opts.includes(SAFE_DECISION);
    saidNo.current?.stop();
    endKeys();
    if (onInterrupt !== undefined) {
      onInterrupt();
    } else {
      onDecide(SAFE_DECISION, "interrupted");
    }
  };

  /** Ctrl+S: a key that has not counted yet does not count any more, and words that stand on the card go along with the message. */
  const steerFromCard = (): void => {
    const words = keys.standing() === undefined ? keys.line.trim() : "";
    keys.dropWaiting();
    enterWaits.drop();
    saidNo.current?.stop();
    awaitingRef.current = undefined;
    keys.line = "";
    setTyped({ line: "" });
    if (words !== "") toMessage(/\S$/u.test(draftNow()) ? ` ${words}` : words);
    onSteer?.();
  };

  const closeReview = (): void => {
    hadRest.current = false; // the closed card had stood there before
    viewTopRef.current = undefined;
    setViewTop(undefined);
    viewScopeRef.current = "request";
    setViewScope("request");
  };
  // The key before was for what stood there then, so another size of the window and a stop of the process begin the wait anew.
  useEffect(() => {
    const takeBack = (): void => {
      openedAt.current = undefined;
    };
    takeBack();
    process.on("SIGCONT", takeBack);
    return () => {
      process.off("SIGCONT", takeBack);
    };
  }, [panelWidth, rows]);

  /** The keys that answer this card, in words. */
  const keysInWords = (): string => [
    ...opts.flatMap((option) => APPROVAL_SHORTCUT_DIGITS[option] === undefined || (option !== "once" && isUnread(option)) || onlyMarks(option) ? [] : [`${APPROVAL_SHORTCUT_DIGITS[option]} ${isUnread(option) ? "show the rest" : labelOf(option)}`]),
    ...(opts.includes(SAFE_DECISION) ? ["Esc deny"] : [])
  ].join(" · ");
  /** What the key of a choice does now. */
  const doesNow = (option: TuiApprovalDecision): string => isUnread(option) ? "show the rest" : labelOf(option, "short");
  /** The line `delta` below the marked one, or the last one there. */
  const lineBeside = (delta: number, from = markNow()): QuestionLine => {
    const lines = linesRef.current;
    return lines[Math.min(Math.max(0, lines.indexOf(from) + delta), lines.length - 1)] ?? SAFE_DECISION;
  };
  const draftNow = (): string => draft?.() ?? gaveRef.current;
  const toMessage = (text: string): void => {
    gaveRef.current += text;
    onStrayInput?.(text);
  };
  const mark = (line: QuestionLine): void => {
    selRef.current = line;
    setSel(line);
  };
  /** Says something on the card. The question stays. */
  const say = (text: string | undefined): false => {
    setRefusal(text);
    return false;
  };
  /** The card ends here: a key that still waited does not count, and a sentence on the card is kept. */
  const endKeys = (): void => {
    const rest = keys.clear();
    if (approvalWords(rest, "").kind === "wish") toMessage(rest); // a "y" was for this card
  };
  const decide = (decision: TuiApprovalDecision, words?: string): boolean => {
    if (decisionPending.current) return true;
    // A decision that this card does not offer is refused by the host, and the card goes on taking keys.
    decisionPending.current = opts.includes(decision);
    saidNo.current?.stop();
    mark(decision);
    clock.answered();
    endKeys();
    if (words === undefined) onDecide(decision);
    else onDecide(decision, undefined, words);
    return decisionPending.current;
  };
  /**
   * The text that was not on the terminal yet, with one line before it: of a new file what follows the closed card, else its first page, and
   * then from the first line that was never there. The rows of the card count once it has stood for as long as an Enter needs.
   */
  const showRest = (): boolean => {
    if (!paintFitsRef.current || !warningVisibleRef.current) return say(APPROVAL_WINDOW_TOO_SMALL);
    const stoodThere = ready() ? stoodLong(rowsStood.current, newFor.current) : 0;
    mark("rest");
    chosenRef.current = true;
    clock.restart();
    if (viewTopRef.current === undefined) {
      openView("request");
      const { seen } = editReviewRef.current;
      for (let at = 0; at < stoodThere; at += 1) seen.add(at);
      if (stoodThere > 1) scrollTo(stoodThere - 1);
      return say(undefined);
    }
    const { total, page, unseen } = fullViewSizeRef.current;
    openedAt.current = undefined;
    scrollTo(Math.min(Math.max(0, total - page), Math.max(0, (unseen() ?? 0) - (page > 1 ? 1 : 0))));
    return false;
  };
  /** How long the lines below an opened text stand there before this key counts. */
  const openedWait = (isDigit: boolean): number => {
    const marked = markNow();
    // On every page before, Down and Enter are "No". Here Down is the yes that covers more, so an arrow to that one ends no wait.
    if (!cameLast.current || (movedSince.current && !isDigit && (marked === "once" || marked === SAFE_DECISION))) return OPENED_FOR_MS;
    return !isDigit && marked === SAFE_DECISION ? LAST_PAGE_NO_MS : LAST_PAGE_MS;
  };
  const isTooEarly = (wait: number): boolean => openedAt.current === undefined || msSince(openedAt.current) < wait;
  /** A key that was on its way for the line that stood there before, also one that waited to be alone while the last lines came. */
  const isForBefore = (): boolean => {
    const isOpen = viewTopRef.current !== undefined;
    if (isOpen ? !isTooEarly(OPENED_FOR_MS) : msSince(changedAt.current) >= LAST_PAGE_MS) return false;
    (isOpen ? openedAt : changedAt).current = Date.now();
    return true;
  };
  const asksToSave = (decision: TuiApprovalDecision): string =>
    `“${labelOf(decision)}” is saved and holds next time too: press Enter once more, or ${APPROVAL_SHORTCUT_DIGITS[decision]}, to save it · nothing is saved yet`;
  /** A yes, whichever key asks for it. Nobody allows what they never had in front of them, and nobody is refused: the key shows it first. */
  const allow = (decision: TuiApprovalDecision): boolean => {
    if (!paintFitsRef.current || !warningVisibleRef.current) return say(browserLoginTakeover ? APPROVAL_UNREVIEWABLE_HINT : APPROVAL_WINDOW_TOO_SMALL);
    // A script is read to its end, on a card of its own; a sign-in page cannot be opened here.
    if (!isQuestion && !editReviewRef.current.allowed) return say(isScriptCard && fullViewAvailableRef.current ? APPROVAL_REVIEW_REQUIRED_HINT : APPROVAL_UNREVIEWABLE_HINT);
    if (isQuestion) {
      const review = editReviewRef.current;
      const isEnough = (decision === "once" || (editsFirst && decision === "session")) && isBeginning.current;
      if (isUnread(decision) || (viewTopRef.current === undefined ? !isEnough && (hidden || !review.allowed) : readsToTheEnd && !review.read)) return showRest();
      if (isForBefore()) return say(CAME_TOO_EARLY);
    }
    if (decision === "session" && noteFirstRef.current !== undefined && noteRead.current !== noteFirstRef.current) return showNote();
    if (PERSISTED_DECISIONS.includes(decision) && awaitingRef.current !== decision) {
      awaitingRef.current = decision;
      mark(decision);
      chosenRef.current = true;
      return say(asksToSave(decision));
    }
    return decide(decision);
  };
  const openView = (scope: "request" | "transaction"): void => {
    // Who opens the text wants to read it, so Enter goes on in it.
    if (isBeginning.current) mark("rest");
    openedAt.current = undefined;
    cameLast.current = false;
    viewScopeRef.current = scope;
    setViewScope(scope);
    viewTopRef.current = 0;
    setViewTop(0);
    setViewNote(undefined);
  };
  const scrollTo = (top: number): void => {
    viewTopRef.current = top;
    setViewTop(top);
    setViewNote(undefined);
  };
  /** The sentence that the answer for the chat needs had no room on the card: the opened text goes to the first row of it that nobody saw. */
  const showNote = (): boolean => {
    if (viewTopRef.current === undefined) openView("request");
    scrollTo(Math.max(0, noteAt.current));
    return say(undefined);
  };
  const noGoesOutLater = (): void => saidNo.current?.start(() => { decide(SAFE_DECISION); });
  const onEnter = (): boolean => {
    const line = markNow();
    if (line === "whole") {
      openView(transactionViewAvailable ? "transaction" : "request");
      return say(undefined);
    }
    const marked = asDecision(line);
    if (markedByDigit.current && line === marked && marked !== SAFE_DECISION && msSince(markStands.current.at) < DIGIT_MARK_MS) {
      markStands.current = { line, at: Date.now() };
      return say(`Not chosen yet. ${whatEnterChooses(marked)}`);
    }
    if (!chosenRef.current && draftNow().trim().length > 0) return say(isQuestion ? TYPED_NOT_CHOSEN : keyNotUsedNotice(ENTER_KEY, "typing", keysInWords()));
    if (isQuestion) {
      if (line === "rest") return showRest();
      // Who presses Enter again because nothing seems to happen can meet a card that has only just come. Of the yes for one time that costs
      // one change. The yes for the whole chat has to be seen first, where the card marks it itself, and the time runs to the press.
      if (!chosenRef.current && marked === "session" && clock.shownMs() - (clock.sinceEnter() ?? 0) < SEEN_MS) return say(WAIT_A_MOMENT);
      if (marked !== SAFE_DECISION) return allow(marked);
      return isForBefore() ? say(CAME_TOO_EARLY) : decide(marked);
    }
    if (marked !== SAFE_DECISION) return allow(marked);
    // The card had marked "no" itself, and people press Enter to say yes: the no waits a moment before it goes out.
    if (chosenRef.current || saidNo.current?.waits() === true || !opts.includes("once")) return decide(marked);
    noGoesOutLater();
    return say(SAID_NO);
  };
  /** "yes" is yes for this one time on every card, whatever is marked. An answer that covers more is given by its line. */
  const wordsOf = (line: string): ReturnType<typeof approvalWords> | { readonly kind: "once" } => {
    const words = approvalWords(line, draftNow());
    // Who learned "only this one" on one card means the same on the next, where the plain yes stands first. "o" alone begins a sentence.
    if (!chatFirst) return words.kind !== "message" && line.trim().length > 1 && saysOnlyNow(line) ? { kind: "once" } : words;
    return draftNow().trim().length === 0 && saysOnlyNow(line) ? { kind: "once" } : words;
  };
  const onWords = (line: string): boolean => {
    const words = wordsOf(line);
    keys.line = "";
    setTyped({ line: "" });
    if (words.kind === "once") return allow("once");
    if (words.kind === "yes") return opts.includes("once") ? allow("once") : say(keysInWords());
    if (words.kind === "no") return decide(SAFE_DECISION);
    if (words.kind === "agrees") {
      toMessage(line);
      return say(!opts.includes("once") ? keysInWords() : chatLeads() ? PRESS_A_KEY.replace("1 to allow", "3 and Enter to allow it once") : PRESS_A_KEY);
    }
    if (words.kind === "none") return say(words.digit === undefined ? `“${line.trim()}” is no answer · ${keysInWords()}` : `for “${line.trim()}” press ${words.digit}`);
    if (words.kind === "wish" && opts.includes(SAFE_DECISION)) {
      const wish = line.trim();
      if (onWish === undefined) {
        toMessage(wish);
        return decide(SAFE_DECISION);
      }
      onWish(wish);
      return decide(SAFE_DECISION, wish);
    }
    toMessage(line);
    return say(isQuestion && !chosenRef.current ? TYPED_NOT_CHOSEN : keyNotUsedNotice(ENTER_KEY, "typing", keysInWords()));
  };
  const onKey = (key: string, wasToMark = false): boolean => {
    if (key === "v" && fullViewAvailableRef.current) {
      openView(transactionViewAvailable ? "transaction" : "request");
      return say(undefined);
    }
    if (key === APPROVAL_TELL_KEY && !browserLoginTakeover && opts.includes(SAFE_DECISION) && draftNow().trim().length === 0) {
      keys.clear();
      setTyped({ line: "" });
      setTellActive(true);
      return say(undefined);
    }
    if (key === "?") return say(`${keysInWords()} · ${APPROVAL_TELL_KEY} tell instead · or type what Omega should do instead, then Enter`);
    if (isScriptCard && key === "d") return decide(SAFE_DECISION);
    if (isScriptCard && key === "a") {
      // The compact card does not show every row: the first `a` opens the whole script, a second one approves.
      if (editReviewRef.current.allowed) return allow("once");
      openView("request");
      return say(undefined);
    }
    if (pagerUnderRef.current && !/^\d$/u.test(key)) {
      const routed = coveredPagerKey(key);
      if (routed.closesPager) onClosePager?.();
      clock.restart(); // the next key may be for the pager too
      return say(routed.notice);
    }
    const decision = digitChoice(key);
    if (decision === undefined) return say(`this card has no ${key} · ${keysInWords()}`);
    // What it does was said when it was pressed: the window can have become low since.
    if (!onlyMarks(decision) && !wasToMark) return allow(decision);
    mark(decision);
    chosenRef.current = true;
    markedByDigit.current = true;
    return say(whatEnterChooses(decision));
  };
  const isKey = (key: string): boolean => /^\d$/u.test(key) || key === "?" || pagerUnderRef.current
    || (key === APPROVAL_TELL_KEY && !browserLoginTakeover && opts.includes(SAFE_DECISION) && draftNow().trim().length === 0)
    || (key === "v" && fullViewAvailableRef.current)
    || (isScriptCard && (key === "a" || key === "d"));
  /** What a second Enter may give while a message waits: yes for this one time, or no. A wider yes only by its digit alone. */
  const asksAgain = (text: string): boolean => {
    const digit = digitChoice(text);
    const { kind } = approvalWords(text, "");
    return (!chatLeads() && digit === "once") || (kind === "yes" && opts.includes("once")) || digit === SAFE_DECISION || (kind === "no" && opts.includes(SAFE_DECISION));
  };
  /** How this digit is given while a message is being written: Enter twice, or the arrow to its row for what holds longer. */
  const wayOf = (digit: string, stands = false): string => {
    const decision = digitChoice(digit);
    if (decision === undefined) return keysInWords();
    if (asksAgain(digit)) return `${stands ? "" : `Press ${digit}, then `}Enter twice: ${decision === SAFE_DECISION ? "no" : "yes, this one time"}`;
    return `For “${labelOf(decision, "short")}”: ${arrowWay(opts.indexOf(decision) - opts.indexOf(asDecision(markNow())))}`;
  };
  const onInput = (input: QuestionInput): boolean => {
    const { waits, gone } = drawnByDigit.current;
    const waiting = keys.pressed() === undefined ? undefined : digitChoice(keys.pressed()!);
    drawnByDigit.current = waiting !== undefined && onlyMarks(waiting) ? { waits: waiting }
      : input.kind === "line" && waits !== undefined && keys.line.length === 0 ? { gone: waits } : {};
    if (input.kind !== "message" && input.kind !== "erase") clock.tookKey();
    if (input.kind !== "enter" && input.kind !== "key" && input.kind !== "line") awaitingRef.current = undefined;
    // A key that waits to be alone gets its time before the no goes out. Anything but a second Enter takes the no's place.
    if (input.kind === "line" && keys.pressed() !== undefined && saidNo.current?.waits() === true) noGoesOutLater();
    if (input.kind !== "enter" && input.kind !== "unused" && !(input.kind === "line" && keys.line.length === 0)) saidNo.current?.stop();
    if (input.kind !== "line") {
      const nextPressed = keys.pressed();
      const nextStands = keys.standing();
      setTyped((was) => (was.line === keys.line && was.pressed === nextPressed && was.stands === nextStands ? was : { line: keys.line, pressed: nextPressed, stands: nextStands }));
    }
    switch (input.kind) {
      case "line":
        setTyped({ line: keys.line, pressed: keys.pressed(), stands: keys.standing() });
        if (keys.line.length > 0) {
          awaitingRef.current = undefined;
          setRefusal(undefined);
        }
        return false;
      case "message":
        if (pagerUnderRef.current && input.pasted !== true) {
          const routed = coveredPagerKey(input.text);
          if (routed.closesPager) onClosePager?.();
          return say(routed.notice);
        }
        toMessage(input.text);
        return say(input.pasted === true ? `pasted text is kept for your message · ${keysInWords()}` : input.again === undefined ? TYPING_ON : isQuestion ? TYPED_NOT_CHOSEN : youWereTyping(input.again, wayOf(input.again), true));
      case "erase":
        gaveRef.current = gaveRef.current.slice(0, -1);
        onStrayErase?.();
        return false;
      case "unused":
        // Who presses again at once is refused again, so the first moment of a question says what to do. Over another window it is a longer one.
        if (isQuestion && input.key === ENTER_KEY && input.why === "new" && newFor.current === QUESTION_NEW_MS && !chosenRef.current && draftNow().trim().length === 0) return say(WAIT_A_MOMENT);
        // Words stand in the box, and nobody has marked anything here: the card says how it is answered. An arrow that came too early hears the same.
        if (isQuestion && !chosenRef.current && input.why !== "pause" && draftNow().trim().length > 0 && (input.key === ENTER_KEY || input.why === "typing")) return say(TYPED_NOT_CHOSEN);
        return say(keyNotUsedNotice(input.key, input.why !== "pause" && input.key === ENTER_KEY && draftNow().trim().length > 0 ? "typing" : input.why, keysInWords()));
      case "esc":
        return decide(SAFE_DECISION);
      case "move": {
        if (isShiftTab.current) return say(SHIFT_TAB_NOTICE);
        const next = lineBeside(input.delta, gone);
        markedByDigit.current = false;
        // Up on the first choice keeps it marked, and now the person has chosen it.
        if (isQuestion || next !== markNow()) chosenRef.current = true;
        mark(next);
        return say(undefined);
      }
      case "words":
        return onWords(input.text);
      case "again":
        setTyped({ line: keys.line, stands: keys.standing(), again: true });
        return false;
      default: {
        const key = input.kind === "enter" ? undefined : input.key;
        setTyped({ line: keys.line });
        if (awaitingRef.current !== undefined && key !== undefined && digitChoice(key) !== awaitingRef.current) awaitingRef.current = undefined;
        return key === undefined ? onEnter() : onKey(key, waits !== undefined && waits === digitChoice(key));
      }
    }
  };
  const answers = (key: string): boolean => !pagerUnderRef.current && digitChoice(key) !== undefined;
  const enterNewForMs = (): number => isQuestion && !chosenRef.current && markNow() === "session" && draftNow().trim().length === 0 ? SEEN_MS : newFor.current;
  latest.current = { draftNow, begun: () => draftNow().trim().length > 0, enterNewForMs, asksAgain, needsCare: approvalNeedsCare(request), isKey, answers, onInput, onStrayInput };

  useInput((ch, inkKey) => {
    const key = asAnswerKey(inkKey, ch); // the held key of a split Esc stays Alt+key: it never decides
    if (submitting || decisionPending.current) {
      // The decision is out, so nothing can decide twice. Ctrl-C still stops the turn, and Esc stops waiting for an
      // acknowledgement that does not come.
      clock.tookKey();
      if (key.ctrl === true && ch === "c") {
        onInterrupt?.();
      } else if (submitting && key.escape === true) {
        onAbandonSubmit?.();
      }
      return;
    }
    if (key.ctrl === true && ch === "c") {
      clock.tookKey();
      interruptCard();
      return;
    }
    // Inline Hermes `t` Tell-instead input mode: capture the user's exact steering correction,
    // deny the tool call on Enter with that reason, or return to the approval card on Esc.
    if (tellModeRef.current) {
      clock.tookKey();
      if (key.escape === true) {
        setTellActive(false);
        setRefusal(undefined);
        return;
      }
      if (key.return === true) {
        const reason = normalizeTellInsteadReason(tellTextRef.current);
        if (reason === undefined) {
          setRefusal("Type what Omega should do instead, then Enter · Esc back");
          return;
        }
        setTellActive(false);
        onTellInstead?.(reason);
        onWish?.(reason);
        decide(SAFE_DECISION, reason);
        return;
      }
      if (key.backspace === true || key.delete === true) {
        tellTextRef.current = tellTextRef.current.slice(0, -1);
        setTellText(tellTextRef.current);
        setRefusal(undefined);
        return;
      }
      if (key.ctrl !== true && key.meta !== true && key.tab !== true) {
        const clean = sanitizeStrayPromptText(ch.replace(NAKED_SGR_MOUSE_REPORT, ""));
        if (clean !== undefined) {
          tellTextRef.current += clean;
          setTellText(tellTextRef.current);
          setRefusal(undefined);
        }
      }
      return;
    }
    if (key.ctrl === true && ch === "s" && key.meta !== true && onSteer !== undefined) {
      clock.tookKey();
      steerFromCard();
      return;
    }
    // The script card's own letters also work in its full view: they close it and wait to be alone, like every key.
    if (viewTopRef.current !== undefined && isScriptCard && (ch === "a" || ch === "d") && key.meta !== true && key.ctrl !== true) closeReview();
    if (viewTopRef.current !== undefined) {
      // All of the command and the diff is open in the card: keys scroll it, and v, q or Esc go back to the choice.
      clock.tookKey();
      enterWaits.drop();
      const sinceKey = msSince(viewKeyAt.current);
      viewKeyAt.current = Date.now();
      // An Enter close behind an arrow or a number is no row of keys: it takes what they chose.
      const isChosen = key.return === true && viewKeyChose.current;
      viewKeyChose.current = key.upArrow === true || key.downArrow === true || /^\d$/u.test(ch);
      const { total, page } = fullViewSizeRef.current;
      const last = Math.max(0, total - page);
      const at = Math.min(viewTopRef.current, last); // the lines can have become fewer
      const step = Math.max(1, page - 1);
      // The choices stand below the text, so their keys work here as on the card: alone, not held, and not at once.
      if (!isScriptCard && key.meta !== true && key.ctrl !== true && (key.return === true || (/^\d+[\r\n]*$/u.test(ch) && digitChoice(ch[0]!) !== undefined))) {
        // It counts from the moment it could be read, so a key before that is not kept for later either.
        const isEarly = isTooEarly(openedWait(key.return !== true));
        // Of a digit that only marks, an Enter in one piece with it is none: the mark has to stand there first.
        const digit = key.return === true ? undefined : digitChoice(ch[0]!);
        const text = digit !== undefined && onlyMarks(digit) ? ch.replace(/^(\d)[\r\n]+$/u, "$1") : ch;
        const isRun = (sinceKey < KEY_OF_ITS_OWN_MS && !isChosen) || text.length > 1;
        const marked = markNow();
        // An Enter behind a digit that still waits is for that digit.
        const isAlone = key.return === true && keys.pressed() === undefined;
        if (isAlone && !isRun && (marked === "whole" || (marked === "rest" && !readsToTheEnd))) {
          // "Show more" asks nothing of the person: it counts at once.
          if (marked === "rest") showRest();
          else scrollTo(Math.min(last, at + step));
          return;
        }
        if (isAlone && !isRun && !isEarly && marked === SAFE_DECISION) {
          decide(SAFE_DECISION);
          return;
        }
        if (isEarly || isRun) {
          keys.dropWaiting();
          const pressed = key.return === true ? ENTER_KEY : ch[0];
          // Where the answers have only just come, the wait begins anew: a hand that goes on in its beat never answers.
          if (isEarly && cameLast.current) openedAt.current = Date.now();
          setViewNote(isEarly ? `too early: press ${pressed} again in a moment` : `let go, wait a moment, then press ${pressed} once`);
          return;
        }
        setViewNote(undefined);
        if (key.return === true) enterWaits.press(() => keys.press(ch, key));
        else keys.press(text, key);
        return;
      }
      keys.dropWaiting();
      if (isQuestion && (key.upArrow === true || key.downArrow === true)) {
        chosenRef.current = true;
        markedByDigit.current = false;
        mark(lineBeside(key.upArrow === true ? -1 : 1));
        // An arrow is no part of a beat of Enter: who moves the mark has seen the choices.
        movedSince.current = true;
        setViewNote(undefined);
        return;
      }
      if (key.escape === true || ch === "q" || ch === "v" || (key.ctrl === true && ch === "o")) {
        closeReview();
        if (key.escape === true) clock.restart(); // a key right behind it was not aimed at the choice
        return;
      }
      const next = key.upArrow === true || ch === "k" ? Math.max(0, at - 1)
        : key.downArrow === true || ch === "j" ? Math.min(last, at + 1)
          : key.pageUp === true || ch === "b" ? Math.max(0, at - step)
            : key.pageDown === true || ch === " " || ch === "f" ? Math.min(last, at + step)
              : ch === "g" ? 0
                : ch === "G" ? last
                  : undefined;
      setViewNote(undefined);
      if (next === undefined) {
        // Anything else is no answer to this text. It is for the card, where what Omega should do instead is written.
        closeReview();
        if (ch.length > 0 && key.ctrl !== true && key.meta !== true && key.tab !== true) keys.press(ch.replace(NAKED_SGR_MOUSE_REPORT, ""), key);
        return;
      }
      // On a slow screen a second key can come before the page of the first one is drawn. Scrolling on from there
      // would leave rows out that were never on screen, so the key does nothing until that page is drawn.
      const drawn = drawnViewRef.current;
      if (ch !== "g" && ch !== "G" && (drawn === undefined || Math.abs(next - drawn.top) > drawn.rows)) return;
      scrollTo(next);
      return;
    }
    if (key.ctrl === true && ch === "o") {
      clock.tookKey();
      awaitingRef.current = undefined;
      if (!fullViewAvailableRef.current || browserLoginTakeover) say(`everything is on this card · ${keysInWords()}`);
      else openView("request");
      return;
    }
    // The chat above the question can be read on. For the question itself the key stays what it was: no answer.
    if (key.pageUp === true || key.pageDown === true) pageChat?.(key.pageUp === true ? "up" : "down");
    // Shift+Tab over the message line allows file edits, so on a file change it is the key of that choice.
    const session = isEdit && key.tab === true && key.shift === true && opts.includes("session");
    const text = ch.replace(NAKED_SGR_MOUSE_REPORT, "");
    if (text.length === 0 && ch.length > 0) return;
    // Everywhere else that key changes the level. Who presses it for that does not expect a mark that goes from "No" to a yes.
    isShiftTab.current = key.tab === true && key.shift === true && !session;
    keys.press(session ? "2" : text, session ? {} : key);
    isShiftTab.current = false;
  }, { isActive: !hasComposerDraft });

  // A digit that waits to be alone already shows what it chooses.
  const pressed = typed.pressed === undefined ? undefined : digitChoice(typed.pressed);
  /** In the opened text of a change that can be allowed before its end, "Show more" is one line, whatever is left of the text. */
  const showsMore = viewTop !== undefined && !readsToTheEnd;
  const selected = pressed ?? asDecision(markedLine(marks(sel), linesRef.current, ownMark, showsMore));
  /** What stands there at once for a key that is taken and waits to be alone. */
  const taken = pressed !== undefined && !onlyMarks(pressed) ? keyArrivedNotice(typed.pressed!, doesNow(pressed), panelWidth, draftNow().trim().length === 0)
    : isQuestion && typed.pressed === ENTER_KEY && typed.line.trim() === "" && selected !== undefined ? keyArrivedNotice(ENTER_KEY, doesNow(selected), panelWidth, false) : undefined;
  const whatEnterDoes = (line: string): string => {
    if (typed.stands !== undefined && typed.again !== true) return isQuestion ? TYPED_NOT_CHOSEN : youWereTyping(typed.stands, wayOf(typed.stands, true));
    const said = typed.stands ?? line.trim();
    const digit = digitChoice(said);
    const yesNow = isUnread("once") ? "show the rest" : "yes, this one time";
    const words = digit === "once" && !chatLeads() ? { kind: "yes" as const } : digit === SAFE_DECISION ? { kind: "no" as const } : wordsOf(line);
    if (draftNow().trim().length > 0 && asksAgain(said)) {
      // Two keys away from the answer, or one: the message that waits can also go on.
      const does = words.kind === "yes" ? yesNow : "no";
      return typed.again === true ? enterAgainNotice(does) : `Enter twice: ${does}`;
    }
    const does = words.kind === "yes" ? yesNow
      : words.kind === "once" ? isUnread("once") ? "show the rest" : lastAnswer(yes ?? {})
      : words.kind === "no" ? "no"
        : words.kind === "wish" ? "no, and Omega reads this"
        : words.kind === "agrees" ? `no answer yet: ${chatLeads() ? "3 and Enter allow it once" : "1 allows"}, Esc is no`
          : words.kind === "message" ? "kept for your message"
            : "no answer";
    return `Enter: ${does} · Backspace deletes`;
  };
  const elapsedMs = approvalWaitMs(request.requestedAt, now, mountAtRef.current);
  const waitLabel = formatApprovalWait(elapsedMs);
  // BLOCKER 4 — show the countdown, not just the elapsed clock (a "waiting Ns" line that never says
  // WHEN the dialog gives up reads as open-ended even once it is not). Piggybacks on waitLabel's own
  // <1s reveal delay and freezes with it when motion is off — same clock, one extra fact.
  const countdownLabel = timeoutMs !== undefined && !browserLoginTakeover && opts.includes(SAFE_DECISION)
    ? formatApprovalCountdown(approvalAutoDenyRemainingMs(elapsedMs, now - mountAtRef.current, timeoutMs))
    : undefined;
  const makePills = (size: "whole" | "brief" | "small" = "whole", keyed = false) => opts.map((opt) => pillOf(opt, keyed ? { digits: true, esc: true } : {
    // UXC-7: identical cell shape for active + inactive (only color/inverse differ) so the option
    // widths don't JUMP as you tab through. Each pill names its key while that key works.
    digits: digitsWork,
    esc: !preempted || ready()
  }, size));
  // No error excerpt: the same complete sanitized notice is measured and painted.
  const visibleError = error === undefined ? undefined : drawnApprovalText(sanitizeApprovalText(error)).replace(/\s+/g, " ").trim();
  // The line under the pills: what is typed here and what Enter does with it, else a notice (kept in every tier), else the gloss.
  const notice = submitting
    ? `Submitting ${labelOf(selected, "short")}... · esc stop waiting · ctrl-c stop the turn`
    : visibleError !== undefined
      ? `Submission failed: ${visibleError} Choose again to retry.`
      : taken !== undefined
        ? taken
      : typed.line.trim().length > 0
        ? `${approvalTypedRow(typed.stands ?? typed.line, Math.max(1, cardWidth(panelWidth)))}\n${whatEnterDoes(typed.line)}`
        : refusal;
  const viewKey = !browserLoginTakeover && typed.line.trim().length === 0;
  const commandTruncation = (shown: readonly string[]) => omegaCommandTruncation(
    shownCommandBytes(request.command, shown), Buffer.byteLength(request.command, "utf8")
  );
  const commandHiddenLine = (shown: readonly string[], overflow: number): string => {
    const cut = commandTruncation(shown);
    return `… +${overflow} more line${overflow === 1 ? "" : "s"}${cut !== undefined ? ` · ${cut.notice} · ctrl-o shows the whole command` : viewKey ? " — v to view" : ""}`;
  };
  const asksTwice = typed.stands !== undefined || (draftNow().trim().length > 0 && asksAgain(typed.line.trim()));
  const hasLine = typed.line.trim().length > 0 && (asksTwice ? "asks" : true);
  const smallKeyed = makePills("small", true);
  // The parts of a question (approval-question.ts). What a yes covers besides, and the tool's own fields, stand in the whole text only.
  const drawn = (text: string): string => drawnApprovalText(redactApprovalTextWithCount(sanitizeApprovalText(text)).text);
  const inOneLine = (text: string): string => drawnInOneLine(redactApprovalTextWithCount(sanitizeApprovalText(text)).text);
  // Nothing stands behind the last line end, so it is no line that could be left out.
  const isOneName = yes?.about === "file" || yes?.about === "address" || yes?.about === "key";
  const mainLines = isOneName ? [drawnInOneLine(displayRequest.command)] : displayRequest.command.replace(/\n+$/u, "").split("\n");
  const oneLine = mainLines.length > 1 ? undefined : mainLines[0]!.trim();
  /** The rows of a field. Only a field begins at the edge: a value that goes on in the next row cannot look like one. */
  const wrapField = (line: string, width: number): readonly string[] =>
    width < 12 || wrapWords(line, width).length < 2 ? wrapWords(line, width) : wrapWords(line, width - 4).map((row, at) => (at === 0 ? row : `    ${row}`));
  const wrapMain = (line: string, width: number): readonly string[] =>
    yes?.shows === undefined || yes.about === "text" ? wrapWords(line, width) : wrapField(line, width);
  const saysCommand = cardKind === "command" && yes?.title === undefined && oneLine !== undefined && oneLine.length <= 60;
  const isNewFile = request.detail?.startsWith("@@ new file ") === true;
  const sentence = !isQuestion ? "" : inOneLine(questionHeadline(cardKind, displayRequest.command, yes, saysCommand ? oneLine : undefined, isNewFile));
  const unsaid = (yes?.beware ?? []).filter((text) => text !== REACHES_OUTSIDE);
  /** Something that the person has to know, or that the tool gets, stands in the whole text only. */
  const hasWider = yes?.again !== undefined && opts.some((option) => option !== "once" && option !== SAFE_DECISION);
  const noteFirst = yes?.noteFirst !== true || !hasWider || yes.note === undefined ? undefined : drawn(forThisChat(yes.note));
  noteFirstRef.current = noteFirst;
  const isLeftOut = yes?.fields !== undefined || (hasWider && !chatFirst && unsaid.length > 0);
  const besides = !isQuestion || yes === undefined ? [] : [
    // What the yes for more covers stands below the text that was read, also for a change to a file.
    ...(!hasWider ? [] : [...(chatFirst ? [] : unsaid), ...(yes.note === undefined ? [] : [yes.note])].map((text) => drawn(forThisChat(text)))),
    ...(yes.fields === undefined ? [] : drawn(yes.fields).split("\n"))
  ];
  // Signs that join letters or pictures stay as they are: only for the others stands a code.
  const standAsCodes = hidden && [displayRequest.command, displayRequest.detail, sentence, ...[yes?.fields, askedBy, request.origin, request.executionTarget, kindBit].map((text) => text === undefined ? undefined : drawn(text))]
    .some((text) => text !== undefined && /\\(?:u|x)\{?[0-9a-f]{2}|\\[bfnrtv0]/iu.test(text));
  /** These stand wherever a yes can be given, also below the opened text. */
  const always = !isQuestion ? [] : [
    ...standingLines,
    ...(askedBy !== undefined ? [`${drawnApprovalText(askedBy)}${askedBy.includes(", ") ? "," : ""} asks.`] : ownChat || originRedacted === undefined ? [] : [`${drawnApprovalText(originRedacted.text)} asks.`]),
    ...(request.executionTarget === undefined ? [] : [`On the computer ${drawnApprovalText(sanitizeApprovalText(request.executionTarget))}.`]),
    ...(kindBit === undefined || kindBit === "command" ? [] : [`It is called ${drawn(kindBit)} there.`]),
    ...(hidden ? [`It holds characters that cannot be seen${standAsCodes ? "; they are shown here as codes" : ""}.`] : []),
    ...(hidesPart ? [APPROVAL_HIDES_PART] : maskedSpanCount > 0 ? [`${maskedSpanCount} secret${maskedSpanCount === 1 ? " is" : "s are"} hidden here.`] : [])
  ];
  const reasons = !isQuestion ? [] : [
    ...always,
    ...(yes === undefined ? [inOneLine(asSentence(approvalFactorSuffix(factor)))] : questionReasons(yes).map((text) => inOneLine(text))),
    // What the first answer covers besides is read before it is given.
    ...(chatFirst ? unsaid.map((text) => drawn(forThisChat(text))) : []),
    ...(trustBit === undefined ? [] : [trustBit]),
    ...(countdownLabel === undefined || waitLabel === undefined ? [] : [countdownLabel])
  ];
  /** The card has room for an empty row above it and one below it. */
  const isAlone = useRef(false);
  const beginning = !isEdit || readsToTheEnd || yes?.takesBack !== true || notShownAtAll > 0 || maskedSpanCount > 0 || displayRequest.detail === undefined ? undefined
    : beginningOf(displayRequest.detail, nameInSentence(drawn(displayRequest.command.replace(/^(?:edit|write) /u, ""))), displayRequest.command.startsWith("write "));
  // What is asked for, and what stands below its headline: when any of it changes, nothing of the card was read.
  const readMeta = JSON.stringify(layoutInput.readMeta);
  const textKey = useMemo(
    () => JSON.stringify([request.id, request.command, request.origin, request.detail, request.takeover, readMeta]),
    [request, readMeta]
  );
  const size = `${panelWidth}x${rows}`;
  /** Who has read it is not asked again because the window has another size now. A text with characters that cannot be seen is opened each time. */
  const staysRead = !hidden && (readText === textKey || hasRead(editReviewRef.current, textKey, newFor.current));
  const wasRead = staysRead || (!hidden && editReviewRef.current.text === textKey && editReviewRef.current.read && editReviewRef.current.size === size);
  const makeQuestion = (): ReturnType<typeof planApprovalCard> | undefined => {
    if (!isQuestion) return undefined;
    const bodyWidth = cardWidth(panelWidth);
    const isSaid = saysCommand || yes?.isSaid === true || isEdit;
    const detailText = displayRequest.detail;
    const body = [
      ...(isSaid ? [] : mainLines.flatMap((line) => wrapMain(line, bodyWidth)).map((text) => ({ text, tone: "main" as const }))),
      ...(detailText === undefined ? [] : layoutDetailRows(detailText, bodyWidth, isEdit))
    ];
    // What the marked yes leaves out stands where the hint is. It takes no more rows, so nothing moves with the mark.
    const withWaiting = (hint: string): string => `${hint}${moreWait === "" ? "" : ` ${moreWait}.`}`, leavesOut = withWaiting(EDITS_LEAVE_OUT);
    const hintNow = isEdit && hasWider && selected === "session" && wrapWords(leavesOut, bodyWidth).length <= wrapWords(withWaiting(QUESTION_HINT), bodyWidth).length ? leavesOut : withWaiting(QUESTION_HINT);
    const counted = isEdit ? headNote(body[0], notShownAtAll > 0) : undefined;
    const planWith = (foot: string | undefined, isFramed: boolean, staysCut = false): QuestionPlan => planQuestion({
      headline: sentence, reasons, body, isSeveral: yes?.files !== undefined, ...(isEdit && detailText !== undefined ? { diff: detailText } : {}),
      ...(counted === undefined ? {} : { countsInHead: (head) => noteBeside(head, counted, panelWidth) !== undefined }),
      more: isLeftOut || transactionViewAvailable || notShownAtAll > 0,
      choices: opts.map((option) => ({ line: option, text: choiceText(option), short: choiceText(option, true), ...(option === SAFE_DECISION ? { inOneRow: "No" } : {}) })),
      unread: hidden || !wasRead,
      opens: hidden || notShownAtAll > 0,
      beginning, editsFirst,
      foot, staysCut, hint: hintNow, keys: questionKeys(bodyWidth, opts.includes(SAFE_DECISION)),
      columns: panelWidth, isFramed, hasSurfaces, rows: approvalCardRowBudget(rows) - (isFramed ? airOfQuestion(hasSurfaces, rows) : 0)
    });
    // Which card stands there does not depend on a line that comes and goes: another card would be read from its beginning.
    // Asked of the question without a notice, so nothing above it moves when one comes.
    const framed = canStandApart(panelWidth, hasSurfaces) ? planWith(undefined, true) : undefined;
    const bare = planWith(undefined, false);
    const budget = approvalCardRowBudget(rows);
    // The empty rows above and below the words take two rows. No text is cut for them, and a long text gives them only where there are plenty.
    const isFramed = framed !== undefined && bare.fits && framed.fits && framed.gap === bare.gap && (framed.foot === undefined) === (bare.foot === undefined) && framed.isBeginning === bare.isBeginning && (standsApart(framed, budget)
      ? framed.hiddenRows === bare.hiddenRows
      : budget >= FRAMED_FROM && bare.hiddenRows > 0);
    isAlone.current = isFramed && standsApart(framed, budget - (hasSurfaces ? 1 : 2));
    const asIs = isFramed ? framed : bare;
    if (!asIs.fits) return undefined;
    // What the card says to a key stands in the rows of the hint, and takes no other one if it can: nothing moves.
    const footRows = (text: string | undefined): number => text === undefined ? 0 : wrappedRows(text, bodyWidth);
    /** The same question with `text` below its choices, and as many rows for it as `over` has there, or `least`. */
    const saying = (text: string, over: QuestionPlan, least = 0): QuestionPlan => {
      const said = planWith(`${text}${"\n ".repeat(Math.max(0, Math.max(least, footRows(over.foot)) - footRows(text)))}`, isFramed, (isEdit ? asIs.hiddenChanged : asIs.hiddenRows) > 0);
      // A line that comes for a moment does not take the yes away that stood there.
      return said.fits && said.isBeginning === asIs.isBeginning ? said : over;
    };
    // The sentence that has to be read stands there while its answer is marked, and its rows are kept before that. Where they are not
    // there, the Enter on its answer opens the text at that sentence.
    const noteNow = viewTop !== undefined ? undefined : noteFirst;
    const withNote = noteNow === undefined ? asIs : saying(selected === "session" ? noteNow : asIs.foot ?? " ", asIs, footRows(noteNow));
    const noted = withNote.hiddenRows === asIs.hiddenRows ? withNote : asIs;
    // The rows of that sentence count too: the empty row above the card is there only where they leave it.
    isAlone.current &&= standsApart(noted, budget - (hasSurfaces ? 1 : 2));
    const alone = notice === undefined || viewTop !== undefined ? noted : saying(notice, noted);
    // What the card says to a key stands above that sentence, where both have room.
    const plan = alone === noted || noteNow === undefined || selected !== "session" || submitting || typed.line.trim() !== "" ? alone : saying(`${notice}\n${noteNow}`, alone);
    return {
      question: plan, tier: "full", inner: plan.width, bodyWidth: plan.bodyWidth, body: plan.body, paintFits: true, metaHidden: false,
      chrome: { headline: undefined, warning: undefined, wait: undefined, meta: [], pillGroups: [], pills: [], gloss: undefined, footer: undefined, tip: undefined, margin: 0, border: false },
      shown: [], overflow: isEdit ? 0 : plan.hiddenRows, detail: [], detailHiddenLine: undefined,
      hiddenChanged: plan.hiddenChanged, notPreviewed: Number.isFinite(notShownAtAll) ? notShownAtAll : 0,
      hidesChanges: plan.hiddenChanged > 0 || notShownAtAll > 0, warningVisible: true, reviewable: Number.isFinite(notShownAtAll),
      anythingHidden: plan.hiddenRows > 0, bodyRows: plan.body.length
    };
  };
  const makePlan = () => makeQuestion() ?? withTheChange(isEdit && yes?.alsoOf !== undefined ? { sentence: yes.beware ?? [], choice: labelOf("session", "small"), says: drawn(`all edits and ${yes.alsoOf}`) } : undefined, layoutInput.readMeta, (readMeta, pill) => planApprovalCard({
    ...layoutInput, readMeta,
    pills: makePills(),
    ...(yes === undefined ? {} : { tightPills: makePills("brief") }),
    smallPills: makePills("small").map((now, index) => ({ now: pill(now), keyed: pill(smallKeyed[index]!) })),
    ...(waitLabel !== undefined ? { waitLine: countdownLabel !== undefined ? `${waitLabel} · ${countdownLabel}` : waitLabel } : {}),
    gloss: { text: notice ?? glossOf(selected), notice: notice !== undefined },
    footer: isScriptCard
      ? { full: approvalScriptFooterHint(labelOf(selected), digitsWork, hasLine), tight: approvalScriptFooterHint(labelOf(selected), digitsWork, hasLine) }
      : { full: approvalFooterHint(labelOf(selected, "short"), hasLine, noWord), tight: approvalTightFooterHint(labelOf(selected, "short"), hasLine, noWord) },
    ...(!isEdit && !browserLoginTakeover ? { commandHiddenLine } : {}),
    viewKey
  }));
  let plan = makePlan();
  // Count the longer labels/gloss as well as the byte notice. Each pass can only shorten the preview;
  // there are at most PREVIEW_LINES rows to remove, so this remains bounded without relaxing the budget.
  if (!isEdit && !browserLoginTakeover && plan.question === undefined && plan.overflow > 0) {
    for (let pass = 0; pass <= PREVIEW_LINES; pass += 1) {
      truncation = commandTruncation(plan.shown);
      const next = makePlan();
      const settled = next.shown.length === plan.shown.length;
      plan = next;
      if (settled) break;
    }
    truncation = commandTruncation(plan.shown);
  }
  const inner = plan.inner;
  // A yes to several files stands only where all their names do.
  if (yes?.files !== undefined && plan.question === undefined) plan = { ...plan, paintFits: false };
  /** The rows of a text, each one beginning at the edge: the blank that a row was broken at belongs to nobody. */
  const rowsOf = (text: string, width: number): readonly string[] => wrapApprovalText(text, width).map((row, at) => (at === 0 ? row : row.replace(/^ (?=\S)/u, "")));
  /** What a choice of a question has beside its mark. */
  const choiceWide = Math.max(1, inner - choiceIndent(panelWidth));
  const toneColor = (tone: ApprovalDetailTone): string => tone === "add"
    ? roles.good
    : tone === "del"
      ? roles.bad
      : tone === "hunk"
        ? roles.dim
        : tone === "note"
          ? roles.waits
          : roles.muted;
  // What stands under the headline of a larger card comes first in the full view of a `small` one.
  const metaRows = layoutInput.readMeta.flatMap((line) => wrapWords(line, plan.bodyWidth)).map((text) => ({ text, tone: "note" as const }));
  const metaInView = plan.metaHidden ? metaRows.length : 0;
  const besidesRows = [
    ...(besides.length === 0 ? [] : [{ text: "", tone: "plain" as const, besides: true as const }]),
    ...besides.flatMap((l) => wrapField(l, plan.bodyWidth).map((text) => ({ text, tone: l === noteFirst ? "plain" as const : "hunk" as const, besides: true as const, ...(l === noteFirst ? { isNote: true as const } : {}) })))
  ];
  const requestViewRows: ReadonlyArray<ApprovalDetailRow & { readonly main?: true; readonly besides?: true; readonly isNote?: true }> = isQuestion && plan.question !== undefined ? [
    ...(isEdit ? [] : mainLines.flatMap((l) => wrapMain(l, plan.bodyWidth)).map((text) => ({ text, tone: "plain" as const, main: true as const }))),
    ...(displayRequest.detail !== undefined ? layoutDetailRows(displayRequest.detail, plan.bodyWidth, isEdit) : []),
    ...besidesRows
  ] : [
    ...(plan.metaHidden ? metaRows : []),
    { text: yes?.about ?? approvalBodyLabel(cardKind), tone: "hunk" },
    ...displayRequest.command.split("\n").flatMap((l) => wrapMain(l, plan.bodyWidth)).map((text) => ({ text, tone: "plain" as const, main: true as const })),
    ...(displayRequest.detail !== undefined
      ? [{ text: approvalDetailLabel(cardKind), tone: "hunk" as const }, ...layoutDetailRows(displayRequest.detail, plan.bodyWidth, isEdit, cardKind === "orchestration-script")]
      : []),
    ...besidesRows
  ];
  const pendingRows = otherPendingFileEdits.flatMap((pending) => {
    const pendingCommand = sanitizeApprovalText(pending.command);
    const pendingDetail = pending.detail === undefined ? undefined : sanitizeApprovalText(pending.detail);
    const command = pending.maskedSpanCount === undefined && pending.kind !== "orchestration-script"
      ? redactApprovalTextWithCount(pendingCommand).text
      : pendingCommand;
    const detail = pendingDetail === undefined
      ? undefined
      : pending.maskedSpanCount === undefined && pending.kind !== "orchestration-script"
        ? redactApprovalTextWithCount(pendingDetail).text
        : pendingDetail;
    return [
      { text: `next pending file · ${drawnApprovalText(command)}`, tone: "hunk" as const },
      ...(detail === undefined ? [] : layoutDetailRows(drawnApprovalText(detail), plan.bodyWidth, true, false).map((row) => ({ ...row, file: fileOf(drawnApprovalText(command)) })))
    ];
  });
  // `v` normally opens the active request. When other file edits are already parked, it opens the
  // held transaction instead, keeping every write behind its approval while showing the full set.
  const transactionRows: ReadonlyArray<ApprovalDetailRow & { readonly main?: true; readonly isNote?: true }> = transactionViewAvailable
    ? [...requestViewRows, { text: "— more pending file changes —", tone: "hunk" as const }, ...pendingRows]
    : requestViewRows;
  const transactionViewOpen = viewScope === "transaction" && transactionViewAvailable;
  fullViewAvailableRef.current = (transactionViewAvailable || plan.anythingHidden || !plan.warningVisible || plan.question?.choices.some(({ line }) => line === "whole" || line === "rest") === true || besides.length > 0) && !browserLoginTakeover;
  const fullViewRows = transactionViewOpen ? transactionRows : requestViewRows;
  // Measure the exact page (including its actual position string), not a maximum
  // digit-count estimate. Every entry below is painted as its own Text node.
  const viewHeadline = transactionViewOpen ? "Review all pending file changes" : plan.tier === "full" ? displayHeadline.full : displayHeadline.short;
  const requiredRows = requestViewRows.flatMap((row, index) => row.besides !== true && (!isEdit || row.main === true
    || row.tone === "add" || row.tone === "del" || row.tone === "note") ? [index] : []);
  // Row identities are positional, counted from the first row of the request; the rows above it are -1, -2 and so on. Same-looking additions and revisits never
  // stand in for an unseen continuation. Another width has other rows, so a text that was not read to its end begins anew there.
  // The card of a low window is another card, also where its text is as wide: what stood on the one was not read on the other.
  const isLowCard = plan.question === undefined;
  const reviewKey = useMemo(() => `${plan.bodyWidth} ${isLowCard} ${textKey}`, [plan.bodyWidth, isLowCard, textKey]);
  if (editReviewRef.current.key !== reviewKey) {
    editReviewRef.current = { ...NO_REVIEW, key: reviewKey, text: textKey, seen: new Set(), fresh: new Set(), wasRead: staysRead };
  }
  const review = editReviewRef.current;
  const isSeen = (index: number): boolean => wasRead || review.seen.has(index - metaInView);
  const notSeenRows = (rowsShown: number): readonly number[] => {
    const from = viewTop ?? 0;
    return requiredRows.filter((index) => (index < from || index >= from + rowsShown) && !isSeen(index));
  };
  const notSeenWith = (rowsShown: number): number => notSeenRows(rowsShown).length;
  /** The files of a card for several that were not seen to their end. */
  const unseenFiles = (rowsShown: number): readonly string[] => [...new Set(notSeenRows(rowsShown).flatMap((index) => requestViewRows[index]!.file ?? []))].map(nameInSentence);
  /** What a yes covers besides what was on the screen. With names it says them all; where they leave no room for the number, that goes. */
  const unseenInWords = (count: number, files: readonly string[]): string => {
    const lines = `to ${count} line${count === 1 ? "" : "s"} you have not seen`;
    if (files.length === 0) return lines;
    const whole = `${lines} (${files.join(", ")})`;
    return approvalCellWidth(`${choiceText("once")}, also ${whole}`) <= choiceWide ? whole : `to what you have not seen of ${files.join(", ")}`;
  };
  /** Where the window has no room for the choices, the marked one stands in this line. */
  const viewHintFor = (rowsShown: number, isEnd: boolean): string => {
    if (isScriptCard) return `${viewNote !== undefined ? `${viewNote} · ` : ""}${takesKeys ? "a approve · d deny · " : ""}${APPROVAL_FULL_VIEW_HINT}`;
    const all = viewLines(rowsShown, isEnd);
    const marked = markedLine(sel, all.map(({ line }) => line), ownMark, showsMore);
    const left = notSeenWith(rowsShown);
    return `${left > 0 && marked === SAFE_DECISION ? `· ${left} ${left === 1 ? "is" : "are"} left before a yes ` : ""}${markOf(true)}${all.find(({ line }) => line === marked)?.text ?? "No"}${viewNote ?? refusal ? ` · ${viewNote ?? refusal}` : ""}`;
  };
  const viewLabel = transactionViewOpen
    ? "pending file changes"
    : isEdit ? (plan.notPreviewed > 0 ? "the change as previewed" : "the whole change") : "the whole request";
  /** What a yes covers stands where it is given, unless the window is too narrow for it. */
  const reach = (option: TuiApprovalDecision): string => choiceText(option, option === "once" ? yes?.files === undefined : inner < 60);
  /** The choices below the opened text. `also`: what a yes to it covers besides. */
  const viewAnswers = (also: readonly string[]): readonly QuestionChoice[] => opts.map((option) => ({
    line: option,
    text: option === SAFE_DECISION ? "No" : `${option === "once" && goesOut ? "Yes, send it" : reach(option)}${also.length === 0 ? "" : `, also ${also.join(" and ")}`}`
  }));
  /** The lines below the opened text. While some of it was never on the terminal, no yes for more than this one time stands there. */
  const viewLines = (rowsShown: number, isEnd: boolean): readonly QuestionChoice[] => {
    const notSeen = notSeenWith(rowsShown);
    const canAllow = opts.some((option) => option !== SAFE_DECISION);
    const no: readonly QuestionChoice[] = opts.includes(SAFE_DECISION) ? [{ line: SAFE_DECISION, text: "No" }] : [];
    // Where only the marked line is drawn, a yes that says what was not seen would not stand on the screen.
    const drawsOne = plan.question === undefined || givesUp >= 4;
    if (notSeen > 0 && canAllow && (readsToTheEnd || drawsOne)) return [{ line: "rest", text: nextLines(Math.min(notSeen, Math.max(1, rowsShown - 1)), notSeen) }, ...no];
    const also = [
      ...(notSeen > 0 ? [unseenInWords(notSeen, unseenFiles(rowsShown))] : []),
      ...(notShownAtAll > 0 ? [Number.isFinite(notShownAtAll) ? `to ${notShownAtAll} line${notShownAtAll === 1 ? "" : "s"} that Omega does not show` : "to a change that is too large to show"] : [])
    ];
    const answers = viewAnswers(also);
    if (notSeen > 0 && canAllow) return [...answers.filter(({ line }) => line === "once"), ...no, { line: "rest", text: "Show more" }];
    return [...answers, ...(isEnd ? [] : [{ line: "whole" as const, text: "Show more" }])];
  };
  const viewNotice = viewNote ?? taken ?? refusal;
  /** What an opened text gives up in a low window, one after the other: the empty rows, the last line, the choices but the yes (it says what was not seen) and the marked one, and that yes. */
  let givesUp = 0;
  /** An opened text has empty rows at both ends of its surface only where the window has many: they would make more pages of it. */
  const hasAirInText = hasSurfaces && !isLowWindow(rows);
  const questionPage = (count: number, said: string | undefined) => {
    const start = viewTop === undefined ? 0 : Math.max(0, Math.min(viewTop, Math.max(0, fullViewRows.length - count)));
    const end = Math.min(fullViewRows.length, start + count);
    const all = viewLines(end - start, end >= fullViewRows.length);
    const marked = markedLine(sel, all.map(({ line }) => line), ownMark, showsMore);
    const choices = givesUp < 3 ? all : all.filter(({ line }, index) => line === marked || (givesUp === 3 && index === 0));
    // The page has the room beside all choices, so the last one holds the lines that were counted before it.
    const beside = givesUp === 0 ? viewAnswers([]) : [];
    const heightOf = (some: readonly QuestionChoice[]): number => some.reduce((sum, { text }) => sum + wrappedRows(text, choiceWide), 0);
    const foot = said ?? (givesUp < 2 ? `Nothing has run yet · ${CHOICE_HINT}${moreWait === "" ? "" : ` · ${moreWait}`}` : "");
    const gap = givesUp === 0 ? 1 : 0;
    const height = wrapWords(sentence, inner).length + always.reduce((sum, text) => sum + wrappedRows(text, inner), 0) + gap * (foot === "" ? 2 : 3) + (hasAirInText && gap === 1 ? airOfQuestion(hasSurfaces, rows) - (always.length > 0 ? 0 : 1) : 0) + fullViewRows.slice(start, end).reduce((sum, row) => sum + wrappedRows(row.text || " ", plan.bodyWidth), 0)
      + Math.max(heightOf(choices), heightOf(beside)) + (foot === "" ? 0 : wrappedRows(foot, inner));
    return { start, position: "", viewHint: foot, choices, gap, fits: height <= approvalCardRowBudget(rows) };
  };
  const page = (count: number, small: boolean, isBare = false): { readonly start: number; readonly position: string; readonly viewHint: string; readonly fits: boolean; readonly choices?: readonly QuestionChoice[]; readonly gap?: number } => {
    if (plan.question !== undefined) return questionPage(count, viewNotice);
    const start = viewTop === undefined ? 0 : Math.max(0, Math.min(viewTop, Math.max(0, fullViewRows.length - count)));
    const end = Math.min(fullViewRows.length, start + count);
    const viewHint = viewHintFor(end - start, end >= fullViewRows.length);
    const counted = `${start + 1}-${end} of ${fullViewRows.length}`;
    const withChoice = `${counted} ${viewHint}`;
    const position = small ? isScriptCard ? `${counted}, ${viewNote ?? smallViewHint(end === fullViewRows.length)}` : isBare ? counted : withChoice
      : `${viewLabel} · lines ${start + 1}–${end} of ${fullViewRows.length}`;
    const chrome = [...(small ? [] : [viewHeadline]), ...(hidden ? [APPROVAL_HIDDEN_TEXT_WARNING] : []),
      ...(maskedSpanCount > 0 ? [formatApprovalMaskedNotice(maskedSpanCount, hidesPart)] : []),
      ...(originLine !== undefined && !(small && ownChat) ? [originLine] : []), ...(executionTargetLine !== undefined ? [executionTargetLine] : []), ...standingLines, position, ...(small ? [] : [viewHint])];
    const body = fullViewRows.slice(start, start + count);
    const fits = panelWidth >= 7 && (small ? 0 : airOfQuestion(hasSurfaces, rows)) + chrome.reduce((sum, text) => sum + wrappedRows(text, inner), 0)
      + body.reduce((sum, row) => sum + wrappedRows(row.text || " ", plan.bodyWidth), 0) <= approvalCardRowBudget(rows)
      && chrome.every((text) => wrapApprovalText(text, inner).every((row) => approvalCellWidth(row) <= inner))
      && body.every((row) => wrapApprovalText(row.text || " ", plan.bodyWidth).every((text) => approvalCellWidth(text) <= plan.bodyWidth));
    return { start, position, fits, viewHint };
  };
  const viewRowsIn = (small: boolean, isBare = false): number => {
    let count = Math.min(fullViewRows.length, approvalCardRowBudget(rows));
    while (count > 0 && !page(count, small, isBare).fits) count -= 1;
    return count;
  };
  // In a window with few rows the frame, the headline and the long key line would leave next to nothing to read in.
  if (plan.question !== undefined) {
    // What has room without the empty rows stands there whole: nobody turns a page for the last lines. The question before a yes is saved takes none of them away.
    const hasRoomForAll = (said: string | undefined): boolean => fullViewRows.length <= approvalCardRowBudget(rows) && questionPage(fullViewRows.length, said).fits;
    if (!hasRoomForAll(viewNotice)) {
      givesUp = 1;
      if (![undefined, ...opts.filter((option) => PERSISTED_DECISIONS.includes(option)).map(asksToSave)].every(hasRoomForAll)) givesUp = 0;
    }
    while (givesUp < 3 && viewRowsIn(false) < Math.min(FULL_VIEW_ROWS, fullViewRows.length)) givesUp += 1;
    if (givesUp === 3 && viewRowsIn(false) === 0) givesUp = 4;
  }
  const wholeView = viewRowsIn(false);
  const smallView = wholeView < Math.min(FULL_VIEW_ROWS, fullViewRows.length);
  const smallRows = smallView ? viewRowsIn(true) : 0;
  // Where the choice behind the count would leave no row for the text, there is only the count.
  const isBare = smallView && smallRows === 0;
  const viewRows = isBare ? viewRowsIn(true, true) : smallView ? smallRows : wholeView;
  const viewPage = page(viewRows, smallView, isBare);
  const viewStart = viewPage.start;
  fullViewSizeRef.current = { total: fullViewRows.length, page: viewRows, unseen: () => requiredRows.find((index) => !isSeen(index)) };
  /** Nothing is left out, so one yes is enough, once it was read. */
  const isAllowed = (isRead: boolean): boolean => browserLoginTakeover ? plan.paintFits : plan.reviewable && plan.notPreviewed === 0 && isRead;
  const standsWhole = plan.paintFits && plan.reviewable && plan.notPreviewed === 0 && (isEdit ? !plan.hidesChanges && plan.overflow === 0 : !plan.anythingHidden);
  /** What can be marked in this drawing. A window with few rows draws the keys of all choices, and has the same two lines as long as text is left. */
  const lines: readonly QuestionLine[] = !isQuestion ? opts
    : viewTop !== undefined ? viewLines(viewRows, viewStart + viewRows >= fullViewRows.length).map(({ line }) => line)
      : plan.question !== undefined ? plan.question.choices.map(({ line }) => line)
        : (hidden || !(isAllowed(wasRead || review.read) || standsWhole)) && opts.some((option) => option !== SAFE_DECISION) ? ["rest", ...opts.filter((option) => option === SAFE_DECISION)] : opts;
  linesRef.current = lines;
  drawsLines.current = isQuestion && (plan.question !== undefined || viewTop !== undefined);
  isBeginning.current = viewTop === undefined && plan.question?.isBeginning === true;
  const marked = markedLine(marks(sel), lines, ownMark, showsMore);
  // A digit that waits to be alone already shows what it chooses.
  const shownMark: QuestionLine = pressed === undefined || viewTop !== undefined ? marked : lines.includes(pressed) ? pressed : "rest";
  // What a key decides on is on the terminal first: the highlight, the typed text, a notice, and the rows the review below counts as seen. Frames wait their turn on a slow screen; these do not.
  const shownRows = viewTop === undefined ? plan.body.map((row) => row.text).join("\n") : `${viewStart}+${viewRows}`;
  usePaintAtOnce(JSON.stringify([reviewKey, shownRows, marked, lines, typed, refusal, viewNote, takesKeys, tellMode, tellText]));
  useLayoutEffect(() => {
    const isResized = review.size !== undefined && review.size !== size;
    if (isResized) {
      review.stood ||= hasStood(review, newFor.current);
      if (msSince(restCameAt.current) < LAID_OUT_TWICE_MS) hadRest.current = false; // nobody saw that line
    }
    if (review.shown !== shownRows) {
      // The window took these rows away before anybody can have read them. While it goes on changing its size, some are never drawn at all.
      if (isResized && !review.stood) review.fresh.forEach((index) => review.seen.delete(index));
      review.fresh.clear();
      review.shown = shownRows;
      review.stood = false;
      review.at = undefined;
    }
    if (review.at === undefined || isResized) {
      review.at = Date.now();
      review.isWaiting = !paintPending();
    }
    review.size = size;
    const see = (index: number): void => {
      if (review.seen.has(index)) return;
      review.seen.add(index);
      review.fresh.add(index);
    };
    drawnViewRef.current = viewTop === undefined ? undefined : { top: viewStart, rows: viewRows };
    if (markStands.current.line !== shownMark) markStands.current = { line: shownMark, at: Date.now() };
    // The answers came in the place of a line that only shows text, so a key that was on its way was not for them.
    const before = selRef.current;
    // In an opened text the mark is on "rest" also when all of it stands there at once.
    const isNew = (hadRest.current && !lines.includes("rest"))
      || ((before === "whole" || (before === "rest" && viewTop !== undefined)) && !lines.includes("whole") && !lines.includes("rest"));
    if (!hadRest.current && lines.includes("rest")) restCameAt.current = Date.now();
    hadRest.current = lines.includes("rest");
    if (hadRest.current) cameLast.current = false;
    if (isQuestion && markNow() !== before) mark(markNow());
    if (viewTop !== undefined && viewPage.fits) {
      if (isNew) {
        openedAt.current = Date.now();
        cameLast.current = true;
        movedSince.current = false;
      }
      openedAt.current ??= Date.now();
    } else if (viewTop === undefined && isNew) changedAt.current = Date.now();
    paintFitsRef.current = viewTop === undefined ? plan.paintFits : viewPage.fits;
    warningVisibleRef.current = (!hidden && maskedSpanCount === 0) || paintFitsRef.current;
    // A page of the card before that this one was drawn with for a moment was read by nobody.
    setUpFor.current ??= question;
    const isItsOwn = setUpFor.current === question;
    if (isItsOwn && viewTop !== undefined && viewPage.fits) {
      for (const index of requiredRows) {
        if (index >= viewStart && index < viewStart + viewRows) see(index - metaInView);
      }
    } else if (isItsOwn && viewTop === undefined && plan.paintFits) {
      if (!plan.metaHidden) metaRows.forEach((_, index) => see(index - metaRows.length));
      if (isEdit) {
        for (const index of requiredRows) {
          if (index >= metaInView && (fullViewRows[index]!.main === true ? plan.overflow === 0 : !plan.hidesChanges)) see(index - metaInView);
        }
      } else if (!plan.anythingHidden) {
        for (const index of requiredRows) see(index - metaInView);
      }
    }
    if (noteFirst !== undefined) {
      if (noteRowsSeen.current.key !== `${reviewKey} ${noteFirst}`) noteRowsSeen.current = { key: `${reviewKey} ${noteFirst}`, rows: new Set() };
      const { rows: seen } = noteRowsSeen.current;
      if (isItsOwn && viewTop !== undefined && viewPage.fits) for (let index = viewStart; index < viewStart + viewRows; index += 1) seen.add(index);
      const next = fullViewRows.findIndex((row, index) => row.isNote === true && !seen.has(index));
      const said = viewTop !== undefined ? undefined : plan.question !== undefined ? plan.question.foot : plan.chrome.gloss;
      noteRead.current = next < 0 || (isItsOwn && plan.paintFits && inOneRow(said ?? "").includes(inOneRow(noteFirst))) ? noteFirst : undefined;
      noteAt.current = next < 0 ? 0 : next;
    }
    // A row that hides something, or that is masked, is read in the whole text.
    if (viewTop === undefined) rowsStood.current = standsNow(rowsStood.current, `${panelWidth} ${question}`, isNewFile && plan.paintFits && !hidden && maskedSpanCount === 0 ? rowsOnCard(plan.question?.body ?? [], requestViewRows) : 0, newFor.current);
    review.read = requiredRows.every(isSeen);
    review.allowed = isAllowed(review.read);
    setReviewAllowed((prev) => (prev === review.allowed ? prev : review.allowed));
    // Where all of it stands on the closed card, only the next size of the window tells whether it stood there long enough.
    if (review.read && (staysRead || (viewTop === undefined && !standsWhole))) setReadText(textKey);
  });

  // The rows of a change stand as on every other place; the plan has counted each of them as one row.
  const paintRow = (row: ApprovalPaintRow & { readonly file?: string; readonly main?: true; readonly besides?: true }, color: string, key: string) => {
    if (!isEdit || row.main === true || row.besides === true || row.tone === "main" || row.tone === "label" || row.tone === "muted" || row.tone === "warning" || row.tone === "note")
      return <Text key={key} color={color}>{wrapApprovalText(row.text || " ", plan.bodyWidth).join("\n")}</Text>;
    if (row.tone === "hunk" && row.file !== undefined) return <Text key={key} color={hasSurfaces ? roles.bright : readInEveryWindow(theme.text)} bold>{row.text || " "}</Text>;
    if (row.counts !== undefined) return <ChangedHead key={key} theme={theme} name={row.file ?? fileOf(displayRequest.command)} {...(notShownAtAll > 0 ? {} : row.counts)} />;
    const number = row.digits === undefined ? "" : String(row.number ?? "").padStart(row.digits);
    const text = row.tone === "hunk" ? inPlainWords(row.text) : row.text;
    return <ChangedLine key={key} theme={theme} kind={row.tone === "plain" ? "context" : row.tone} number={row.tone === "hunk" && text !== BETWEEN_PLACES ? "" : number} text={text} width={plan.bodyWidth} changed={row.changed} isAiry isAcross isWholeFile={isNewFile} file={row.file ?? fileOf(displayRequest.command)} {...(row.goesOn === true ? { goesOn: true } : {})} />;
  };

  if (hasComposerDraft) {
    return (
      <ApprovalWaitingBanner
        theme={theme}
        request={request}
        pendingCount={pendingCount}
        columns={panelWidth}
        hasComposerDraft
        {...(draftStashShortcut !== undefined ? { stashShortcut: draftStashShortcut } : {})}
      />
    );
  }

  if (tellMode) {
    const tellWidth = Math.max(16, cardWidth(panelWidth));
    return (
      <Box flexDirection="column" flexShrink={0} marginTop={1}>
        <QuestionCard
          theme={theme}
          columns={panelWidth}
          head={wrapWords("Tell Omega what to do instead", tellWidth)}
          rows={rows}
          hasFrame
        >
          <Text color={roles.muted}>
            {wrapWords(`Denies: ${displayRequest.command.replace(/\s+/g, " ").trim()}`, tellWidth).join("\n")}
          </Text>
          <Box marginTop={1} flexDirection="column" flexShrink={0}>
            <Text color={roles.bright}>
              <Text bold color={roles.you}>{"› "}</Text>
              {tellText.length > 0 ? tellText : <Text color={roles.dim}>Type your instruction and press Enter…</Text>}
            </Text>
          </Box>
          <Box marginTop={1} flexDirection="column" flexShrink={0}>
            {refusal !== undefined ? (
              <Text color={roles.waits}>{refusal}</Text>
            ) : (
              <HintRow theme={theme} hints={["Enter deny & tell agent · Esc back to approval"]} />
            )}
          </Box>
        </QuestionCard>
      </Box>
    );
  }

  if (plan.question !== undefined) {
    const { width, reasons: why, body, choices, foot, gap, lead, isFramed, saysCounts } = plan.question;
    const isOpen = viewTop !== undefined;
    const stands = isFramed && !isOpen;
    // "The first 9:" is true of the closed card only.
    const head = isOpen ? wrapWords(sentence, width) : plan.question.headline;
    const note = isOpen && yes?.files !== undefined ? noteBeside(head, placeOf(fullViewRows, viewStart), panelWidth) : saysCounts && !isOpen ? noteBeside(head, headNote(displayRequest.detail === undefined ? undefined : layoutDetailRows(displayRequest.detail, plan.bodyWidth, true)[0], notShownAtAll > 0), panelWidth) : undefined;
    // Without a fill behind it, what has to be read takes the colour that reads in every window.
    const plainText = hasSurfaces ? roles.text : readInEveryWindow(theme.text);
    const bodyText = hasSurfaces ? roles.bright : plainText;
    const rowsNow = isOpen ? fullViewRows.slice(viewStart, viewStart + viewRows).map((row) => ({ row, color: row.main === true ? bodyText : toneColor(row.tone) }))
      : body.map((row) => ({ row, color: row.tone === "main" ? bodyText : row.tone === "label" || row.tone === "muted" || row.tone === "warning" ? roles.muted : toneColor(row.tone) }));
    const shownChoices = isOpen ? viewPage.choices ?? [] : choices;
    const line = isOpen ? viewPage.viewHint || undefined : foot;
    const space = isOpen ? viewPage.gap ?? 0 : gap;
    const above = isOpen ? always : why;
    /** The empty row below the head is the one of the surface. */
    const isAiry = isOpen ? hasAirInText && space === 1 : hasSurfaces && isFramed;
    const first = above.length > 0 ? space : isOpen ? (isAiry ? 0 : space) : lead;
    // While words stand on the card, Enter is for them and for no choice.
    const isWriting = pressed === undefined && (typed.line.trim() !== "" || typed.stands !== undefined);
    return (
      <Box flexDirection="column" flexShrink={0} marginTop={stands && isAlone.current ? 1 : 0} marginBottom={stands && isAlone.current && !hasSurfaces ? 1 : 0}>
        <QuestionCard theme={theme} columns={panelWidth} head={head} note={note} rows={rows} isTight={!isAiry} hasFrame={stands}>
          {above.map((text, i) => <Text key={`why-${i}`} color={plainText}>{rowsOf(text, width).join("\n")}</Text>)}
          {rowsNow.length === 0 ? null : <Box marginTop={first} flexDirection="column" flexShrink={0}>
            {rowsNow.map(({ row, color }, i) => paintRow(row, color, `row-${i}`))}
          </Box>}
          <Box marginTop={rowsNow.length === 0 ? first : space} flexDirection="column" flexShrink={0}>
            <Answers theme={theme}>
              {shownChoices.map(({ line: name, text }) => (
                <ChoiceRow key={`choice-${name}`} theme={theme} rows={rowsOf(text, choiceWide)} isMarked={name === shownMark && !isWriting} hasKeys={takesKeys || submitting} />
              ))}
            </Answers>
          </Box>
          {line === undefined ? null : <Box marginTop={space} flexDirection="column" flexShrink={0}>
            {footOf(line, isOpen || notice === undefined ? "hint" : visibleError !== undefined && !submitting ? "bad" : typed.line.trim() !== "" && pressed === undefined ? "typed" : "said", noteFirst)
              .map((words, i) => rowsOf(words.text, width).map((text, j) => words.tone === "dim"
                ? <HintRow key={`foot-${i}-${j}`} theme={theme} hints={[text]} />
                : <Text key={`foot-${i}-${j}`} color={roles[words.tone]}>{words.name === undefined || j > 0 ? null : <Text bold color={roles.accent}>{words.name}</Text>}{text || " "}</Text>
              ))}
          </Box>}
        </QuestionCard>
      </Box>
    );
  }

  const textIn = (text: string, color: string, key?: string) => <Text key={key} color={color}>{wrapApprovalText(text, inner).join("\n")}</Text>;
  const card = (title: string | undefined, isRoomy: boolean, parts: ReactNode) => (
    <QuestionCard theme={theme} columns={panelWidth} head={title === undefined ? [] : rowsOf(title, inner)} rows={rows} isTight={!isRoomy}>
      {parts}
    </QuestionCard>
  );
  if (viewTop !== undefined) {
    return card(smallView ? undefined : viewHeadline, !smallView, <>
      {hidden ? textIn(APPROVAL_HIDDEN_TEXT_WARNING, roles.waits) : null}
      {maskedSpanCount > 0 ? textIn(formatApprovalMaskedNotice(maskedSpanCount, hidesPart), roles.waits) : null}
      {originLine !== undefined && !(smallView && ownChat) ? textIn(originLine, roles.dim) : null}
      {executionTargetLine !== undefined ? textIn(executionTargetLine, roles.dim) : null}
      {standingLines.map((line) => textIn(line, roles.dim, line))}
      {textIn(viewPage.position, roles.dim)}
      <Box flexDirection="column" flexShrink={0}>
        {fullViewRows.slice(viewStart, viewStart + viewRows).map((row, i) => (
          paintRow(row, row.main === true ? textOnCard(theme) : toneColor(row.tone), `view-${viewStart + i}`)
        ))}
      </Box>
      {smallView ? null : textIn(viewPage.viewHint, roles.dim)}
    </>);
  }

  const chrome = plan.chrome;
  const shownPill = asDecision(shownMark);
  const paintColor = (tone: (typeof plan.body)[number]["tone"]): string => tone === "main" ? textOnCard(theme)
    : tone === "label" ? roles.dim : tone === "muted" ? roles.muted : tone === "warning" ? roles.waits : toneColor(tone);
  const pillLook = (isShown: boolean) => !isShown ? { color: roles.muted }
    : roles.plate === undefined ? { color: roles.waits, inverse: true, bold: true } : { color: roles.plateInk, backgroundColor: roles.plate, bold: true };
  return card(chrome.headline, chrome.border, <>
    {chrome.warning !== undefined ? textIn(chrome.warning, roles.waits) : null}
    {chrome.wait !== undefined ? textIn(chrome.wait, roles.dim) : null}
    {chrome.meta.map((line, i) => textIn(line, roles.dim, `meta-${i}`))}
    <Box flexDirection="column" marginTop={chrome.margin} flexShrink={0}>
      {plan.body.map((row, i) => paintRow(row, paintColor(row.tone), `body-${i}`))}
    </Box>
    <Box marginTop={chrome.margin} flexDirection="column" flexShrink={0}>
      {chrome.pillGroups.map((group, groupIndex) => (
        <Text key={`pills-${groupIndex}`}>{group.map((index) => <Text key={opts[index]} {...pillLook(shownPill === opts[index])}>{wrapApprovalText(chrome.pills[index]!, inner).join("\n")}</Text>)}</Text>
      ))}
    </Box>
    {chrome.gloss !== undefined ? textIn(chrome.gloss, visibleError !== undefined ? roles.bad : notice !== undefined ? roles.waits : roles.muted) : null}
    <Box marginTop={chrome.margin} flexDirection="column" flexShrink={0}>
      {chrome.footer !== undefined ? textIn(chrome.footer, roles.dim) : null}
      {chrome.tip !== undefined ? textIn(chrome.tip, roles.dim) : null}
    </Box>
  </>);
}

/** Display only origin + path so OAuth query parameters and fragments never enter terminal scrollback. */
export function browserLoginDestination(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") ? sanitizeExternalTerminalText(`${url.origin}${url.pathname}`) : undefined;
  } catch {
    return undefined;
  }
}

/** Which rows of the request a person has had on the terminal, and whether that is enough for a yes. */
/** So many rows of a new file, from the first on, stand on the closed card as in its whole text. The one that says how long it is can stand in the head. */
function rowsOnCard(card: readonly ApprovalPaintRow[], all: readonly ApprovalDetailRow[]): number {
  const from = all[0]?.tone === "hunk" && card[0]?.tone !== "hunk" ? 1 : 0;
  const other = card.findIndex((row, at) => {
    const same = all[from + at];
    return same === undefined || same.tone !== row.tone || same.number !== row.number || same.text !== row.text;
  });
  const count = other < 0 ? card.length : other;
  return count === 0 ? 0 : from + count;
}

/** The rows that stand on a closed card in a window `in` which nothing else changed, since when, and how many of them had stood long enough before. */
interface Stood { readonly in: string; readonly count: number; readonly since: number; readonly before: number }
/** So many of them can have been read. A window that grows brings rows that nobody has read yet. */
const stoodLong = ({ count, since, before }: Stood, wait: number): number => Date.now() - since >= wait ? count : before;
const standsNow = (was: Stood, now: string, count: number, wait: number): Stood =>
  was.in !== now ? { in: now, count, since: Date.now(), before: 0 }
    : count > was.count ? { in: now, count, since: Date.now(), before: stoodLong(was, wait) }
    : count < was.count ? { ...was, count, before: Math.min(was.before, count) } : was;

interface EditReview {
  key: string;
  /** What is asked for, word for word. */
  text: string;
  /** It was read to its end already, at another size of the window. */
  wasRead: boolean;
  seen: Set<number>;
  /** Those of them that came with the rows of the last drawing. */
  fresh: Set<number>;
  /** Nothing is left out, so one yes is enough. */
  allowed: boolean;
  /** Every row that Omega can show was on the terminal. */
  read: boolean;
  /** The rows that the last render drew, and the size of the window. */
  shown?: string;
  size?: string;
  /** Since when they stand there at this size, and whether their frame still had to wait then. */
  at?: number | undefined;
  isWaiting?: boolean;
  /** They stood there long enough at a size before this one. */
  stood?: boolean;
}

const NO_REVIEW: EditReview = { key: "", text: "", wasRead: false, seen: new Set(), fresh: new Set(), allowed: false, read: false };
/** So long (ms) a frame waits after the last change of the window's size, at the most (`tallPauseMs` in patches/ink). */
const FRAME_WAITS_MS = 150;
/** One new size of the window is laid out in two steps, the second one within this time (ms). */
const LAID_OUT_TWICE_MS = 25;

/** Whether the rows of the last drawing have stood on the terminal as long as a question has to before a yes to it counts (`newFor`, ms). */
function hasStood({ at, isWaiting }: EditReview, newFor: number): boolean {
  return at !== undefined && msSince(at) >= newFor + (isWaiting === true ? FRAME_WAITS_MS : 0);
}

/** Whether this text was read to its end, as far as the last drawing knows. */
function hasRead(review: EditReview, text: string, newFor: number): boolean {
  return review.text === text && (review.wasRead || (review.read && (review.stood === true || hasStood(review, newFor))));
}

/** The choices of a question: yes, no, and what covers more than this one time below them, where one key too many does not land. */
const QUESTION_ORDER: readonly TuiApprovalDecision[] = ["once", "deny", "session", "always"];
/** All of them, the first ten, none. */
const SOME_SECOND_ORDER: readonly TuiApprovalDecision[] = ["once", "session", "deny"];
/** The same for a command that only tests, checks or builds the project. The keys keep their meaning: 1 is only this time. */
const CHAT_FIRST_ORDER: readonly TuiApprovalDecision[] = ["session", "deny", "once", "always"];
/** And for a change to a file that /undo takes back: both of its yeses, then no. */
const EDITS_FIRST_ORDER: readonly TuiApprovalDecision[] = ["session", "once", "deny", "always"];

/**
 * The line that is marked. When the one with this name is gone, the text was read, or other text stands there: then it is the
 * choice that the card marks itself, or "no". `showsMore`: `whole` is the same line on the screen as `rest`.
 */
function markedLine(mark: QuestionLine, lines: readonly QuestionLine[], own: TuiApprovalDecision, showsMore: boolean): QuestionLine {
  if (lines.includes(mark)) return mark;
  if ((mark === "once" || mark === "whole" || mark === own) && lines.includes("rest")) return "rest";
  if (mark === "rest" && showsMore && lines.includes("whole")) return "whole";
  if ((mark === "rest" || mark === "whole") && lines.includes(own)) return own;
  return lines.includes(SAFE_DECISION) ? SAFE_DECISION : lines[0] ?? SAFE_DECISION;
}

/** The choice whose key does what the line does. */
const asDecision = (line: QuestionLine): TuiApprovalDecision => line === "rest" || line === "whole" ? "once" : line;
const SHIFT_TAB_NOTICE = "Shift+Tab does nothing here. Up or Down, then Enter.";
const EDITS_LEAVE_OUT = "Deletes and settings files still ask each time.";
const QUESTION_HINT = "Or write what it should do instead.";
const TYPED_NOT_CHOSEN = "You were typing, so nothing was chosen. Up or Down, then Enter.";
const WAIT_A_MOMENT = "Wait a moment, then press Enter once.";
/** Whoever looks at a card has seen it after this long (ms), and a finger on its way has stopped. */
const SEEN_MS = 1_200;
const CAME_TOO_EARLY = "The choices had only just changed: press it again in a moment.";

/** No digits stand on the lines of a question. */
const forThisChat = (text: string): string => text.replace("With 2 it", "With the yes for this chat it");
/** With so many rows a text that is longer than the window has empty rows around it too. */
const FRAMED_FROM = 30;

/** The keys of a question, below what can be written: as many as the row holds. */
const questionKeys = (width: number, hasNo: boolean): string =>
  [["Up and Down choose", "Enter answers", ...(hasNo ? ["Esc denies"] : [])], ["Enter answers", ...(hasNo ? ["Esc denies"] : [])]]
    .map((keys) => keys.join(" · ")).find((keys) => keys.length <= width) ?? "Enter answers";

/** What the first row of a change says: how many lines come and go, or that the file is new. Undefined where not all of them are known. */
function headNote(row: ApprovalPaintRow | undefined, isPartOnly: boolean): readonly Wording[] | undefined {
  if (row === undefined || isPartOnly) return undefined;
  if (row.counts !== undefined) return [countsSaid(row.counts.added, row.counts.removed), countsSaid(row.counts.added, row.counts.removed, true)];
  const text = inPlainWords(row.text);
  return text === row.text ? undefined : [text];
}
/** Where a page begins that has no name of a file in its first row. */
function placeOf(rows: readonly ApprovalDetailRow[], start: number): readonly Wording[] | undefined {
  const { file, tone } = rows[start] ?? {};
  const number = rows.slice(0, start + 1).reduce<number | undefined>((last, row) => row.number ?? last, undefined);
  return file === undefined || tone === "hunk" || number === undefined ? undefined : [`${nameInSentence(file)}, from line ${number}`];
}
/** The one that has room behind the last row of the head, the short one in a window that is not wide. */
function noteBeside(head: readonly string[], notes: readonly Wording[] | undefined, columns: number): Wording | undefined {
  const left = cardWidth(columns) - approvalCellWidth(head.at(-1) ?? "") - 2;
  const some = columns >= 90 ? notes : notes?.slice(-1);
  return some?.find((note) => wordsWidth(note) <= left);
}

/** Stands before what the person writes on the card, as in the chat: as wide as the sign that {@link approvalTypedRow} gives the row. */
const PERSON = "❯ ";
interface FootRow { readonly text: string; readonly tone: "muted" | "dim" | "waits" | "bad" | "bright"; readonly name?: string }
const inOneRow = (text: string): string => text.replace(/\s+/gu, " ").trim();
/** The rows below the choices, each with its job. */
const footOf = (text: string, kind: "hint" | "said" | "bad" | "typed", note?: string): readonly FootRow[] => text.split("\n").map((row, index) =>
  row === note ? { text: row, tone: "muted" } : kind === "hint" ? { text: row, tone: index === 0 && (row.startsWith(QUESTION_HINT) || row.startsWith(EDITS_LEAVE_OUT)) ? "muted" : "dim" }
    : kind === "typed" && index === 0 && row.startsWith("› ") ? { text: row.slice(2), tone: "bright", name: PERSON }
      : { text: row, tone: kind === "bad" ? "bad" : "waits" });
const asSentence = (text: string): string => text === "" ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/u.test(text) ? "" : "."}`;

/** `Omega wants to run npm install in shop`. `line`: the command, when it is short enough to stand in it. */
function questionHeadline(kind: ReturnType<typeof approvalCardKind>, command: string, yes: CardYes | undefined, line: string | undefined, isNewFile: boolean): string {
  if (line !== undefined) return `Omega wants to run ${line}${yes?.place === undefined ? "" : ` in ${yes.place}`}`;
  if (kind === "file_edit" && yes?.title === undefined) return `Omega wants to ${isNewFile ? "write" : "change"} ${command.replace(/^(?:edit|write) /u, "")}`;
  return (yes === undefined ? approvalHeadline(kind) : approvalHeadlineIn(kind, yes)).replace(/^⚠ /u, "");
}

/** A name that numbers follow: in marks when it could be read as a part of the sentence. */
const nameInSentence = (name: string): string => /[\s,:;.](?=\s|\d)|[,:;]|\s/u.test(name) ? `“${name.replace(/[“”]/gu, '"')}”` : name;

/** The line that shows more of the text, and what is left of it. */
const nextLines = (next: number, left: number): string =>
  `Show the next ${next === 1 ? "line" : `${next} lines`}, ${left} ${left === 1 ? "is" : "are"} left`;

/** `New file, 59 lines` for the row that a new file begins with. */
const inPlainWords = (row: string): string => (/^@@ -\d/u.test(row) ? BETWEEN_PLACES : row.replace(/^@@ new file · ([\d,]+ lines?) @@$/u, "New file, $1"));
/** The name of the file in `edit src/cart.js`. */
const fileOf = (command: string): string => command.replace(/^(?:edit|write) /u, "").replace(/\n[^]*$/u, "");

/** All files of the card with their lines, in one row, or one below the other where they are many. */
function namesOfFiles(files: NonNullable<CardYes["files"]>): readonly string[] {
  const names = files.map(({ name, lines }) => `${nameInSentence(name)} ${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`);
  return names.length > FILES_IN_A_ROW ? names : names.length === 0 ? [] : [names.join(", ")];
}
/** As many as the mark can stand on a yes for (several-new-files.ts). */
const FILES_IN_A_ROW = 6;

/** Why it is asked, only where the first line does not say it. */
function questionReasons(yes: CardYes): readonly string[] {
  return [
    ...namesOfFiles(yes.files ?? []),
    ...(yes.runs !== undefined && yes.changedFrom === undefined ? [`It runs your project's own script, in ${yes.runs.file}: ${yes.runs.text}`] : approvalRunsLines(yes)),
    ...(yes.warns === undefined ? [] : [asSentence(yes.warns)]), ...(yes.always === undefined || (yes.title ?? "").startsWith("delete") ? [] : [asSentence(yes.always)]),
    ...(yes.because === undefined ? [] : [`Asks because ${yes.because}.`]),
    ...((yes.beware ?? []).includes(REACHES_OUTSIDE) ? [REACHES_OUTSIDE] : [])
  ];
}

/** A choice in words. What the wider yes covers is said by the choice itself. */
function questionChoice(option: TuiApprovalDecision, yes: CardYes | undefined, kind: ReturnType<typeof approvalCardKind>, short = false, chatFirst = false): string {
  if (option === "deny") return yes?.no === undefined ? "No" : asSentence(yes.no).replace(/\.$/u, "");
  if (option === "session" && yes?.onlySome !== undefined) return asSentence(yes.onlySome).replace(/\.$/u, "");
  // The answer for the chat stands before it.
  if (option === "once" && chatFirst) return yes?.once === undefined && kind === "file_edit" ? "Yes, only this one" : asSentence(lastAnswer(yes ?? {})).replace(/\.$/u, "").replace(short ? /,.*$/u : /(?!)/u, "");
  if (option === "once") return short ? "Yes" : asSentence(yes?.once ?? "yes").replace(/\.$/u, "");
  if (option === "always") return yes?.lasting === undefined ? "Yes, also after I close Omega" : `Yes, always for ${yes.lasting}, also after I close Omega`;
  if (yes?.forMessage === true) return "Yes, for this message";
  const what = yes?.brief ?? (kind === "file_edit" ? "all edits in this folder" : kind === "orchestration" ? "splitting work into tasks" : "exactly this");
  // Only an answer that is kept with the chat holds when the chat is opened again.
  const isKept = yes?.again === undefined ? kind === "file_edit" : !yes.again.endsWith(UNTIL_CLOSED);
  const until = isKept ? "in this chat" : "until I close Omega", too = yes?.alsoAfter === undefined ? "" : `, ${yes.alsoAfter},`;
  // "Yes, git commands that lose nothing until …" would say that they lose something later.
  if (chatFirst && yes?.brief === yesToGit("").brief) return short ? `Yes, ${until}` : `Yes, for ${what}, ${until}`;
  if (chatFirst && kind !== "file_edit") return short ? `Yes${too === "" ? "," : too} ${until}` : `Yes, ${what.replaceAll('"', "")}${too} ${until}`;
  if (!isKept) return short ? `Yes${too === "" ? "," : too} until I close Omega` : `Yes, for ${what}${too} until I close Omega`;
  // The marked line says what an Enter gives, also where there is little room.
  if (short && chatFirst) return `Yes, ${what.length > 30 ? "all edits in this folder" : what}`;
  if (short) return `Yes${too === "" ? "," : too} for this chat`;
  return what.startsWith("all edits") ? `Yes, and ${what} in this chat${yes?.alsoOf === undefined ? "" : `, also of ${yes.alsoOf}`}` : `Yes, always for ${what}${too} in this chat`;
}

/** How long the whole text stands there before a yes to it counts: who pressed twice did not see it. */
const OPENED_FOR_MS = 1_000;

/** The same where the answers have come in the place of "Show the next lines": the beat of the hand must not go on into one of them. */
const LAST_PAGE_MS = 3_000;
/** How long a mark stands that a digit has moved, before an Enter chooses it. */
const DIGIT_MARK_MS = 1_000;

/** For Enter on "No" there: a slip is no yes. */
const LAST_PAGE_NO_MS = 2_000;

/** A key this close behind another one is one of a row, or one that is held down. */
const KEY_OF_ITS_OWN_MS = 500;

/** The words of the card in place of the call as a script knows it. Only the card takes them: a notice, a rule and an event keep the command. */
function asShown(asked: TuiApprovalRequest): TuiApprovalRequest {
  if (asked.yes?.shows === undefined) return asked;
  const { detail: _asTheToolGetsIt, maskedSpanCount: _inTheCommand, ...rest } = asked;
  return { ...rest, command: asked.yes.shows };
}

/** Lines of the change that Omega leaves out of its own preview, and that nothing here can show; infinite when it shows none of them. */
function linesNotShownAtAll(request: TuiApprovalRequest): number {
  if (request.kind !== "file_edit" || request.detail === undefined) return 0;
  if (/^@@ rewrites the file · \d+ → \d+ lines \(too large to diff here\) @@$/u.test(request.detail)) return Number.POSITIVE_INFINITY;
  return splitApprovalPreviewCap(request.detail).notPreviewed;
}

import { splitApprovalPreviewCap } from "./approval-card-text.js";
import { BETWEEN_PLACES, ChangedHead, ChangedLine, countsSaid } from "./ChangedLine.js";
import { choiceIndent, ChoiceRow } from "./surface/ChoiceRow.js";
import { airOfQuestion, Answers, QuestionCard } from "./surface/QuestionCard.js";
import { HintRow, wordsWidth, type Wording } from "./surface/index.js";
import type { ApprovalPaintRow } from "./approval-card-layout.js";
import { beginningOf, canStandApart, cardWidth, planQuestion, standsApart, type QuestionChoice, type QuestionLine, type QuestionPlan } from "./approval-question.js";
import { typesIntoPage } from "../../plain-tool-card.js";
import { UNTIL_CLOSED } from "../../kept-families.js";
import { CHOICE_HINT, markOf } from "./choice-hint.js";
import { redactForCard } from "../../card-part-hidden.js";
import { approvalRunsLines, lastAnswer, REACHES_OUTSIDE } from "../../approval-runs-lines.js";
import type { CardYes } from "../../types.js";
import { msSince } from "../typing-pause.js";
import { approvalScriptFooterHint } from "./approval-script-compact.js";
import { asAnswerKey, lastAnsweringKey, missedAnswerKey } from "../terminal-input-guard.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";
import { SaidNo } from "./said-no.js";
import { smallViewHint } from "./approval-card-small.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { whyWithoutTrust } from "../../approval-decline-copy.js";
import { isLowWindow } from "../page.js";
import { readInEveryWindow, rolesOf, textOnCard } from "../theme.js";

/**
 * In a window of a few rows the sentence about what the wider yes covers besides would push out a changed line, or has no row
 * itself. There the choice says it, in place of the sentence; `v` still shows the whole of it.
 */
function withTheChange(
  wider: { readonly sentence: readonly string[]; readonly choice: string; readonly says: string } | undefined,
  lines: readonly string[],
  planWith: (lines: readonly string[], pill: (text: string) => string) => ReturnType<typeof planApprovalCard>
): ReturnType<typeof planApprovalCard> {
  const plan = planWith(lines, (text) => text);
  if (wider === undefined || !(plan.hidesChanges || plan.metaHidden)) return plan;
  const says = (text: string): string => text.replace(wider.choice, () => wider.says);
  const without = lines.filter((line) => !wider.sentence.includes(line));
  // Where a change is not whole, no yes counts before `v` has shown all of it.
  return [without, lines].map((some) => planWith(some, says)).find((said) => !said.hidesChanges) ?? plan;
}
