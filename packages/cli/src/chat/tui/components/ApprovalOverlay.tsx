import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import type { K1SemanticIdentity, K1DisplayEnvelope } from "../../decision-surface-envelope.js";
import { countAddedRedactionSpans, formatApprovalMaskedNotice, APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, redactApprovalTextWithCount, sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { Box, Text, useInput, useStdout } from "ink";
import { useApprovalAutoDeny } from "./useApprovalAutoDeny.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TuiApprovalDecision, TuiApprovalDenyCause, TuiApprovalRequest, WithTheme } from "../types.js";
import { approvalFactorSuffix } from "../../approval-risk-gloss.js";
import { ENTER_KEY, QUESTION_NEW_MS, QUESTION_OVER_WINDOW_MS, QuestionKeys, type QuestionInput } from "../consent-gesture.js";
import {
  APPROVAL_SAFE_DECISION as SAFE_DECISION,
  APPROVAL_SHORTCUT_DIGITS,
  approvalDigitDecision,
  approvalOpeningIndex,
  approvalOptionKey,
  approvalOptionsForRequest,
  approvalWords,
  enterAgainNotice,
  keyArrivedNotice,
  keyNotUsedNotice,
  wentIntoMessage,
  PERSISTED_DECISIONS
} from "./approval-keys.js";
import { approvalNeedsCare } from "./approval-default-tier.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { coveredPagerKey } from "./approval-covered-pager.js";
import {
  approvalBodyLabel, approvalDetailLabel, approvalCardKind, approvalCellWidth, approvalTypedRow,
  approvalHeadline, approvalHeadlineIn, approvalKindGloss, approvalYesGloss, approvalYesLabel, approvalYesLines,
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
  PERSISTED_DECISIONS,
  approvalOpeningIndex,
  approvalOptionKey,
  approvalOptionsForRequest,
  approvalWords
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
   * (`timed_out`), or Ctrl-C with no `onInterrupt` host (`interrupted`). Absent ⇒ the person's choice.
   */
  readonly onDecide: (decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause) => void;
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
  /** The pager's `q` reached this card: close the pager underneath (the card stays). */
  readonly onClosePager?: () => void;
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
  request,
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
  onAbandonSubmit,
  preempted = false,
  coversPager = false,
  onClosePager
}: ApprovalOverlayProps) {
  const { paintPending } = useStdout();
  const browserLoginTakeover = request.takeover?.kind === "browser_login_takeover";
  const notShownAtAll = linesNotShownAtAll(request);
  // What the card cannot show to its end is allowed one time only.
  const opts = notShownAtAll === 0 ? approvalOptionsForRequest(request) : approvalOptionsForRequest(request).filter((option) => option === "once" || option === "deny");
  const panelWidth = Math.max(1, Math.floor(columns || 1));
  const cardKind = approvalCardKind(browserLoginTakeover ? undefined : request.kind, request.allowedDecisions);
  const isEdit = cardKind === "file_edit";
  const pendingFileEdits = pendingRequests.filter((pending) => approvalCardKind(pending.kind, pending.allowedDecisions) === "file_edit");
  const otherPendingFileEdits = pendingFileEdits.filter((pending) => pending.id !== request.id);
  // Several tool calls can already be waiting on the same turn. Keep their writes held, but offer an
  // explicit aggregate review so the operator can see the change set before answering the first card.
  const transactionViewAvailable = isEdit && otherPendingFileEdits.length > 0;
  const factor = request.factor ?? request.risk;
  // Once per question, not once per redraw: a request can be a megabyte long, and the clock redraws the card all the time.
  const hidden = useMemo(() => request.hasHiddenControlCharacters === true || hasHiddenApprovalText([
    request.command, request.origin, request.detail, request.risk, request.factor, request.kind, request.takeover?.loginUrl, error
  ]) || hasHiddenApprovalText(request.takeover?.loginUrl, true)
    || [request.command, request.origin, request.executionTarget, request.detail, error].some((text) => text !== undefined && hasUnseenText(text)), [request, error]);
  // Only layout/rendering consumes this projection; choices and callbacks keep request.
  const { displayRequest, originRedacted, maskedSpanCount } = useMemo(() => {
    const commandSanitized = sanitizeApprovalText(request.command);
    const detailSanitized = request.detail !== undefined ? sanitizeApprovalText(request.detail) : undefined;
    const shouldRedactUnscreened = request.maskedSpanCount === undefined && request.kind !== "orchestration-script";
    const originSanitized = request.origin !== undefined ? sanitizeApprovalText(request.origin) : undefined;
    const commandRedacted = shouldRedactUnscreened ? redactApprovalTextWithCount(commandSanitized) : { text: commandSanitized, maskedSpans: 0 };
    const detailRedacted = detailSanitized === undefined
      ? undefined
      : shouldRedactUnscreened ? redactApprovalTextWithCount(detailSanitized) : { text: detailSanitized, maskedSpans: 0 };
    const originRedacted = originSanitized === undefined
      ? undefined
      : shouldRedactUnscreened ? redactApprovalTextWithCount(originSanitized) : { text: originSanitized, maskedSpans: 0 };
    const k1RedactedSpans = request.decisionDisplay?.fields.reduce((total, field) => {
      if (field.redactions.length === 0) return total;
      const added = field.redactions.reduce((sum, redaction) => sum + Math.max(1, countAddedRedactionSpans(field.original, redaction.replacement)), 0);
      return total + added;
    }, 0) ?? 0;
    const maskedSpanCount = Math.max(
      request.maskedSpanCount ?? 0,
      k1RedactedSpans,
      commandRedacted.maskedSpans + (detailRedacted?.maskedSpans ?? 0) + (originRedacted?.maskedSpans ?? 0)
    );
    const displayRequest = {
      ...request,
      command: drawnApprovalText(commandRedacted.text),
      ...(detailRedacted !== undefined ? { detail: drawnApprovalText(detailRedacted.text) } : {})
    };
    return { displayRequest, originRedacted, maskedSpanCount };
  }, [request]);
  const destination = browserLoginTakeover ? browserLoginDestination(request.takeover?.loginUrl) : undefined;
  const takeoverBody = [
    { text: "Omega is paused while you sign in directly in the managed browser.", tone: "main" as const },
    { text: "After you finish, choose resume. Credentials stay out of this terminal.", tone: "muted" as const },
    ...(destination !== undefined ? [{ text: `sign-in page · ${destination}`, tone: "label" as const }] : [])
  ];
  const queueLabel = approvalQueueLabel(pendingCount);
  const transactionLabel = transactionViewAvailable
    ? `review all ${pendingFileEdits.length} pending file changes · press v`
    : undefined;
  // A kind the headline already states is not repeated as a meta line.
  const kindBit = browserLoginTakeover || cardKind !== "command" || request.yes !== undefined ? undefined : request.kind;
  // Provenance is persistent chrome, not command bytes or a collapsible detail preview.
  // The same sanitized line is measured and painted in every card tier and pager page.
  const originLine = askedBy !== undefined ? `from · ${askedBy}` : originRedacted === undefined ? undefined : `from · ${drawnApprovalText(originRedacted.text)}`;
  /** The chat the person sits at asks itself (live-controller.ts): the one origin a card without room leaves out. */
  const ownChat = request.origin === "foreground";
  const executionTargetLine = request.executionTarget === undefined
    ? undefined
    : `on remote workspace ${drawnApprovalText(sanitizeApprovalText(request.executionTarget))}`;
  // Names of the project stand in these lines, so they are shown like the command: hidden characters as codes, secrets masked.
  const yes = browserLoginTakeover ? undefined : request.yes;
  const noWord = yes === undefined ? "deny" : "no";
  const yesLines = yes === undefined ? [] : approvalYesLines(yes).map((line) => drawnApprovalText(redactApprovalTextWithCount(sanitizeApprovalText(line)).text));
  const trustBit = request.askedForLackOfTrust === true ? ASKED_FOR_LACK_OF_TRUST : undefined;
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
  const [typed, setTyped] = useState<{ readonly line: string; readonly pressed?: string | undefined; readonly again?: true }>({ line: "" });
  /** Fallback start for the wait clock when the request has no `requestedAt`. */
  const mountAtRef = useRef(Date.now());
  const mountedRequestRef = useRef(request.id);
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
  const isScriptCard = cardKind === "orchestration-script";
  /** Nobody can take this back, so all of it is on the terminal before a yes counts. */
  const needsCare = approvalNeedsCare(request);
  // What goes out after private data was read is read to its end as well.
  const readsToTheEnd = needsCare || request.factor === "trifecta_egress";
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
        ...(maskedSpanCount > 0 ? [formatApprovalMaskedNotice(maskedSpanCount)] : [])
      ];
      return warningLines.length > 0 ? { warning: warningLines.join("\n") } : {};
    })(),
    ...(tipText !== undefined ? { tip: tipText } : {}),
    previewLines: PREVIEW_LINES
  };
  const openingIndex = (): number => approvalOpeningIndex(opts, request);
  const [sel, setSel] = useState(openingIndex);
  /** The marked choice. A ref, because two keys can come before the next render. */
  const selRef = useRef(sel);
  /** The person marked it, and not the card. */
  const chosenRef = useRef(false);
  const decisionPending = useRef(false);
  /** The transcript pager is, or was for this card, underneath. */
  const pagerUnderRef = useRef(coversPager);
  if (coversPager) { pagerUnderRef.current = true; }
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  /** A choice that is saved was asked for, and waits for its second key. */
  const awaitingRef = useRef<TuiApprovalDecision | undefined>(undefined);
  /** What went to the message line from here, for a host that does not say what stands there. */
  const gaveRef = useRef("");
  /** The no of an untouched Enter, which waits a moment for a `u`. */
  const saidNo = useRef<SaidNo>(undefined);
  saidNo.current ??= new SaidNo();
  /** What the keys do now. `keys` lives as long as the card and always asks the newest render. */
  const latest = useRef({ draftNow: (): string => "", begun: (): boolean => false, asksAgain: (_text: string): boolean => false, needsCare: true, isKey: (_key: string): boolean => false, answers: (_key: string): boolean => false, onInput: (_input: QuestionInput): boolean => false, onStrayInput });
  const keysRef = useRef<QuestionKeys>(undefined);
  keysRef.current ??= new QuestionKeys({
    shownMs: clock.shownMs,
    newForMs: () => newFor.current,
    typing: clock.typing,
    typedOn: clock.typedOn,
    begun: () => latest.current.begun(),
    sinceSameKey: clock.sinceSameKey,
    asksAgain: (text) => latest.current.asksAgain(text),
    // At a card that needs care the key of the last answer waits longer, however long ago that was. A tapped digit is not
    // heard sooner there, and one in a message that is being typed stays text: nobody can take that yes back.
    answeredLast: (withinMs) => lastAnsweringKey(latest.current.needsCare ? Number.POSITIVE_INFINITY : withinMs),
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
  /**
   * What the opened text is for: the choice that opened it, or "read" when the person opened it to read. A yes there is the
   * second key, and only then something runs. Undefined: another key, another size or a stop took the first one back.
   */
  const openedFor = useRef<TuiApprovalDecision | "read" | undefined>(undefined);
  /** When its first page was on the terminal. */
  const openedAt = useRef<number | undefined>(undefined);
  /** The last key in the opened text. A yes there is a key of its own, never one of a row or one that is held down. */
  const viewKeyAt = useRef(Number.NEGATIVE_INFINITY);
  /** Written on each render: the card hides something `v` can show, and the full view's size. */
  const fullViewAvailableRef = useRef(false);
  const fullViewSizeRef = useRef<{ readonly total: number; readonly page: number; readonly unseen: () => number | undefined }>({ total: 0, page: 1, unseen: () => undefined });
  // Only committed on-screen rows count as reviewed, never a keypress or an unpainted scroll target.
  const editReviewRef = useRef<EditReview>({ key: "", seen: new Set(), allowed: false, read: false });
  /** The full view's page in the last drawn frame. */
  const drawnViewRef = useRef<{ readonly top: number; readonly rows: number } | undefined>(undefined);
  const warningVisibleRef = useRef(false);
  const paintFitsRef = useRef(false);

  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, onTick: () => setNow(Date.now()) }),
    [motion]
  );

  useEffect(() => {
    const landing = openingIndex();
    selRef.current = landing;
    setSel(landing);
    chosenRef.current = false;
    decisionPending.current = false;
    pagerUnderRef.current = coversPager;
    newFor.current = preempted ? QUESTION_OVER_WINDOW_MS : QUESTION_NEW_MS;
    keys.clear();
    setTyped({ line: "" });
    // A second press of the key that answered the card before came while no card stood here: the person hears of it.
    const missed = missedAnswerKey();
    setRefusal(missed === undefined ? undefined : keyNotUsedNotice(missed, "new", ""));
    awaitingRef.current = undefined;
    gaveRef.current = "";
    mountedRequestRef.current = request.id;
    mountAtRef.current = Date.now();
    setNow(mountAtRef.current);
    viewTopRef.current = undefined;
    setViewTop(undefined);
    viewScopeRef.current = "request";
    setViewScope("request");
    openedFor.current = undefined;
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

  const closeReview = (): void => {
    viewTopRef.current = undefined;
    setViewTop(undefined);
    viewScopeRef.current = "request";
    setViewScope("request");
    openedFor.current = undefined;
  };
  // The first key was for what stood there then: another size of the window and a stop of the process take it back.
  useEffect(() => {
    const takeBack = (): void => {
      openedFor.current = undefined;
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
    ...opts.flatMap((option) => APPROVAL_SHORTCUT_DIGITS[option] === undefined ? [] : [`${APPROVAL_SHORTCUT_DIGITS[option]} ${labelOf(option)}`]),
    ...(opts.includes(SAFE_DECISION) ? ["Esc deny"] : [])
  ].join(" · ");
  const draftNow = (): string => draft?.() ?? gaveRef.current;
  const toMessage = (text: string): void => {
    gaveRef.current += text;
    onStrayInput?.(text);
  };
  const mark = (option: TuiApprovalDecision): void => {
    selRef.current = Math.max(0, opts.indexOf(option));
    setSel(selRef.current);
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
  const decide = (decision: TuiApprovalDecision): boolean => {
    if (decisionPending.current) return true;
    // A decision that this card does not offer is refused by the host, and the card goes on taking keys.
    decisionPending.current = opts.includes(decision);
    saidNo.current?.stop();
    mark(decision);
    clock.answered();
    endKeys();
    onDecide(decision);
    return decisionPending.current;
  };
  /**
   * A yes, whichever key asks for it. When something is not on the card, the first one opens the whole text, with the yes
   * below it, and only the second one allows: nobody allows what they never had in front of them, and nobody is refused.
   */
  const allow = (decision: TuiApprovalDecision): boolean => {
    if (!paintFitsRef.current || !warningVisibleRef.current) return say(browserLoginTakeover ? APPROVAL_UNREVIEWABLE_HINT : APPROVAL_WINDOW_TOO_SMALL);
    // A script is read to its end, on a card of its own; a sign-in page cannot be opened here.
    if ((browserLoginTakeover || isScriptCard) && !editReviewRef.current.allowed) return say(isScriptCard && fullViewAvailableRef.current ? APPROVAL_REVIEW_REQUIRED_HINT : APPROVAL_UNREVIEWABLE_HINT);
    if (!browserLoginTakeover && !isScriptCard && (hidden || !editReviewRef.current.allowed)) {
      const isOpen = viewTopRef.current !== undefined;
      const isSecond = isOpen && openedAt.current !== undefined && (openedFor.current === decision || openedFor.current === "read");
      if (!isSecond) {
        if (!isOpen) openView("request");
        openedFor.current = decision;
        openedAt.current = isOpen ? Date.now() : undefined;
        clock.restart();
        // Nobody can take this back: there the mark stands on "no" again, and only a key of the person moves it.
        if (needsCare) mark(SAFE_DECISION);
        else mark(decision);
        chosenRef.current = true;
        return say(undefined);
      }
      // What cannot be undone is read to the end: each yes shows the next page, and the last one allows.
      if (readsToTheEnd && !editReviewRef.current.read) {
        const { total, page, unseen } = fullViewSizeRef.current;
        // To the first line that was never on the screen, with one line before it: who jumped to the end still has the middle to read.
        const next = Math.min(Math.max(0, total - page), Math.max(0, (unseen() ?? 0) - (page > 1 ? 1 : 0)));
        openedAt.current = undefined;
        viewTopRef.current = next;
        setViewTop(next);
        clock.restart();
        return false;
      }
    }
    if (PERSISTED_DECISIONS.includes(decision) && awaitingRef.current !== decision) {
      awaitingRef.current = decision;
      mark(decision);
      chosenRef.current = true;
      return say(`“${labelOf(decision)}” is saved and holds next time too: press Enter once more, or ${APPROVAL_SHORTCUT_DIGITS[decision]}, to save it · nothing is saved yet`);
    }
    return decide(decision);
  };
  const openView = (scope: "request" | "transaction"): void => {
    openedFor.current = "read";
    openedAt.current = undefined;
    viewScopeRef.current = scope;
    setViewScope(scope);
    viewTopRef.current = 0;
    setViewTop(0);
    setViewNote(undefined);
  };
  const noGoesOutLater = (): void => saidNo.current?.start(() => { decide(SAFE_DECISION); });
  const onEnter = (): boolean => {
    const marked = opts[selRef.current] ?? SAFE_DECISION;
    if (!chosenRef.current && draftNow().trim().length > 0) return say(keyNotUsedNotice(ENTER_KEY, "typing", keysInWords()));
    if (marked !== SAFE_DECISION) return allow(marked);
    // The card had marked "no" itself, and people press Enter to say yes: the no waits a moment before it goes out.
    if (chosenRef.current || saidNo.current?.waits() === true || !opts.includes("once")) return decide(marked);
    noGoesOutLater();
    return say(SAID_NO);
  };
  const onWords = (line: string): boolean => {
    const words = approvalWords(line, draftNow());
    keys.line = "";
    setTyped({ line: "" });
    if (words.kind === "yes") return opts.includes("once") ? allow("once") : say(keysInWords());
    if (words.kind === "no") return decide(SAFE_DECISION);
    if (words.kind === "agrees") {
      toMessage(line);
      return say(opts.includes("once") ? PRESS_A_KEY : keysInWords());
    }
    if (words.kind === "none") return say(words.digit === undefined ? `“${line.trim()}” is no answer · ${keysInWords()}` : `for “${line.trim()}” press ${words.digit}`);
    if (words.kind === "wish" && opts.includes(SAFE_DECISION)) {
      const wish = line.trim();
      if (onWish === undefined) toMessage(wish);
      else onWish(wish);
      return decide(SAFE_DECISION);
    }
    toMessage(line);
    return say(keyNotUsedNotice(ENTER_KEY, "typing", keysInWords()));
  };
  const onKey = (key: string): boolean => {
    if (key === "v" && fullViewAvailableRef.current) {
      openView(transactionViewAvailable ? "transaction" : "request");
      return say(undefined);
    }
    if (key === "?") return say(`${keysInWords()} · or type what Omega should do instead, then Enter`);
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
    const decision = approvalDigitDecision(key, opts);
    return decision === undefined ? say(`this card has no ${key} · ${keysInWords()}`) : allow(decision);
  };
  const isKey = (key: string): boolean => /^\d$/u.test(key) || key === "?" || pagerUnderRef.current
    || (key === "v" && fullViewAvailableRef.current)
    || (isScriptCard && (key === "a" || key === "d"));
  /** What a second Enter may give while a message waits: yes for this one time, or no. A wider yes only by its digit alone. */
  const asksAgain = (text: string): boolean => {
    const digit = approvalDigitDecision(text, opts);
    const { kind } = approvalWords(text, "");
    return digit === "once" || digit === SAFE_DECISION || (kind === "yes" && opts.includes("once")) || (kind === "no" && opts.includes(SAFE_DECISION));
  };
  const onInput = (input: QuestionInput): boolean => {
    if (input.kind !== "message" && input.kind !== "erase") clock.tookKey();
    if (input.kind !== "enter" && input.kind !== "key" && input.kind !== "line") awaitingRef.current = undefined;
    // A key that waits to be alone gets its time before the no goes out. Anything but a second Enter takes the no's place.
    if (input.kind === "line" && keys.pressed() !== undefined && saidNo.current?.waits() === true) noGoesOutLater();
    if (input.kind !== "enter" && input.kind !== "unused" && !(input.kind === "line" && keys.line.length === 0)) saidNo.current?.stop();
    switch (input.kind) {
      case "line":
        setTyped({ line: keys.line, pressed: keys.pressed() });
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
        return say(input.pasted === true ? `pasted text is kept for your message · ${keysInWords()}` : input.again !== undefined ? wentIntoMessage(input.again) : TYPING_ON);
      case "erase":
        gaveRef.current = gaveRef.current.slice(0, -1);
        onStrayErase?.();
        return false;
      case "unused":
        return say(keyNotUsedNotice(input.key, input.key === ENTER_KEY && draftNow().trim().length > 0 ? "typing" : input.why, keysInWords()));
      case "esc":
        return decide(SAFE_DECISION);
      case "move": {
        const next = Math.min(Math.max(0, selRef.current + input.delta), opts.length - 1);
        if (next !== selRef.current) chosenRef.current = true;
        mark(opts[next] ?? SAFE_DECISION);
        return say(undefined);
      }
      case "words":
        return onWords(input.text);
      case "again":
        setTyped({ line: keys.line, again: true });
        return false;
      default: {
        const key = input.kind === "enter" ? undefined : input.key;
        setTyped({ line: keys.line });
        if (awaitingRef.current !== undefined && key !== undefined && approvalDigitDecision(key, opts) !== awaitingRef.current) awaitingRef.current = undefined;
        return key === undefined ? onEnter() : onKey(key);
      }
    }
  };
  const answers = (key: string): boolean => !pagerUnderRef.current && approvalDigitDecision(key, opts) !== undefined;
  latest.current = { draftNow, begun: () => draftNow().trim().length > 0, asksAgain, needsCare: approvalNeedsCare(request), isKey, answers, onInput, onStrayInput };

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
    // The script card's own letters also work in its full view: they close it and wait to be alone, like every key.
    if (viewTopRef.current !== undefined && isScriptCard && (ch === "a" || ch === "d") && key.meta !== true && key.ctrl !== true) closeReview();
    if (viewTopRef.current !== undefined) {
      // All of the command and the diff is open in the card: keys scroll it, and v, q or Esc go back to the choice.
      clock.tookKey();
      const sinceKey = msSince(viewKeyAt.current);
      viewKeyAt.current = Date.now();
      const { total, page } = fullViewSizeRef.current;
      const last = Math.max(0, total - page);
      const at = Math.min(viewTopRef.current, last); // the lines can have become fewer
      const step = Math.max(1, page - 1);
      // The choices stand below the text, so their keys work here as on the card: alone, not held, and not at once.
      if (!isScriptCard && key.meta !== true && key.ctrl !== true && (key.return === true || (/^\d+$/u.test(ch) && approvalDigitDecision(ch[0]!, opts) !== undefined))) {
        const digit = approvalDigitDecision(ch[0] ?? "", opts);
        // It counts from the moment it could be read, so a key before that is not kept for later either.
        const isEarly = openedFor.current !== undefined && (openedAt.current === undefined || msSince(openedAt.current) < OPENED_FOR_MS);
        const isRun = sinceKey < KEY_OF_ITS_OWN_MS || ch.length > 1;
        if (isEarly || isRun || (key.return === true && opts[selRef.current] === SAFE_DECISION)) {
          keys.dropWaiting();
          const pressed = key.return === true ? ENTER_KEY : ch[0];
          setViewNote(isEarly ? `too early, this had only just opened: press ${pressed} again` : isRun ? `let go, wait a moment, then press ${pressed} once` : "Enter is no answer here");
          return;
        }
        if (digit !== undefined && openedFor.current !== "read" && openedFor.current !== digit) openedFor.current = undefined;
        setViewNote(undefined);
        keys.press(ch, key);
        return;
      }
      keys.dropWaiting();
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
      viewTopRef.current = next;
      setViewTop(next);
      return;
    }
    if (key.ctrl === true && ch === "o") {
      clock.tookKey();
      awaitingRef.current = undefined;
      if (!fullViewAvailableRef.current || browserLoginTakeover) say(`everything is on this card · ${keysInWords()}`);
      else openView("request");
      return;
    }
    // Shift+Tab over the message line allows file edits, so on a file change it is the key of that choice.
    const session = isEdit && key.tab === true && key.shift === true && opts.includes("session");
    const text = ch.replace(NAKED_SGR_MOUSE_REPORT, "");
    if (text.length === 0 && ch.length > 0) return;
    keys.press(session ? "2" : text, session ? {} : key);
  });

  // A digit that waits to be alone already shows what it chooses.
  const pressed = typed.pressed === undefined ? undefined : approvalDigitDecision(typed.pressed, opts);
  const shownSel = pressed === undefined ? sel : opts.indexOf(pressed);
  const selected = opts[Math.min(shownSel, opts.length - 1)] ?? "deny";
  const whatEnterDoes = (line: string): string => {
    const digit = approvalDigitDecision(line.trim(), opts);
    const words = digit === "once" ? { kind: "yes" as const } : digit === SAFE_DECISION ? { kind: "no" as const } : approvalWords(line, draftNow());
    if (draftNow().trim().length > 0 && asksAgain(line.trim())) {
      // Two keys away from the answer, or one: the message that waits can also go on.
      const does = words.kind === "yes" ? "yes, this one time" : "no";
      return typed.again === true ? enterAgainNotice(does) : `Enter twice: ${does}`;
    }
    const does = words.kind === "yes" ? "yes, this one time"
      : words.kind === "no" ? "no"
        : words.kind === "wish" ? "no, and Omega reads this"
        : words.kind === "agrees" ? "no answer yet: 1 allows, Esc is no"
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
      : pressed !== undefined
        ? keyArrivedNotice(typed.pressed!, labelOf(pressed, "short"), panelWidth, draftNow().trim().length === 0)
      : typed.line.trim().length > 0
        ? `${approvalTypedRow(typed.line, Math.max(1, panelWidth - 6))}\n${whatEnterDoes(typed.line)}`
        : refusal;
  const viewKey = !browserLoginTakeover && typed.line.trim().length === 0;
  const commandTruncation = (shown: readonly string[]) => omegaCommandTruncation(
    shownCommandBytes(request.command, shown), Buffer.byteLength(request.command, "utf8")
  );
  const commandHiddenLine = (shown: readonly string[], overflow: number): string => {
    const cut = commandTruncation(shown);
    return `… +${overflow} more line${overflow === 1 ? "" : "s"}${cut !== undefined ? ` · ${cut.notice} · ctrl-o shows the whole command` : viewKey ? " — v to view" : ""}`;
  };
  const asksTwice = draftNow().trim().length > 0 && asksAgain(typed.line.trim());
  const hasLine = typed.line.trim().length > 0 && (asksTwice ? "asks" : true);
  const smallKeyed = makePills("small", true);
  const makePlan = () => planApprovalCard({
    ...layoutInput,
    pills: makePills(),
    ...(yes === undefined ? {} : { tightPills: makePills("brief") }),
    smallPills: makePills("small").map((now, index) => ({ now, keyed: smallKeyed[index]! })),
    ...(waitLabel !== undefined ? { waitLine: countdownLabel !== undefined ? `${waitLabel} · ${countdownLabel}` : waitLabel } : {}),
    gloss: { text: notice ?? glossOf(selected), notice: notice !== undefined },
    footer: isScriptCard
      ? { full: approvalScriptFooterHint(labelOf(selected), digitsWork, hasLine), tight: approvalScriptFooterHint(labelOf(selected), digitsWork, hasLine) }
      : { full: approvalFooterHint(labelOf(selected, "short"), hasLine, noWord), tight: approvalTightFooterHint(labelOf(selected, "short"), hasLine, noWord) },
    ...(!isEdit && !browserLoginTakeover ? { commandHiddenLine } : {}),
    viewKey
  });
  let plan = makePlan();
  // Count the longer labels/gloss as well as the byte notice. Each pass can only shorten the preview;
  // there are at most PREVIEW_LINES rows to remove, so this remains bounded without relaxing the budget.
  if (!isEdit && !browserLoginTakeover && plan.overflow > 0) {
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
  const toneColor = (tone: ApprovalDetailTone): string => tone === "add"
    ? theme.success
    : tone === "del"
      ? theme.danger
      : tone === "hunk"
        ? theme.dim
        : tone === "note"
          ? theme.warn
          : theme.muted;
  // What stands under the headline of a larger card comes first in the full view of a `small` one.
  const metaRows = layoutInput.readMeta.flatMap((line) => wrapWords(line, plan.bodyWidth)).map((text) => ({ text, tone: "note" as const }));
  const metaInView = plan.metaHidden ? metaRows.length : 0;
  const requestViewRows: ReadonlyArray<ApprovalDetailRow & { readonly main?: true }> = [
    ...(plan.metaHidden ? metaRows : []),
    { text: yes?.about ?? approvalBodyLabel(cardKind), tone: "hunk" },
    ...displayRequest.command.split("\n").flatMap((l) => wrapWords(l, plan.bodyWidth)).map((text) => ({ text, tone: "plain" as const, main: true as const })),
    ...(displayRequest.detail !== undefined
      ? [{ text: approvalDetailLabel(cardKind), tone: "hunk" as const }, ...layoutDetailRows(displayRequest.detail, plan.bodyWidth, isEdit, cardKind === "orchestration-script")]
      : [])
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
      ...(detail === undefined ? [] : layoutDetailRows(drawnApprovalText(detail), plan.bodyWidth, true, false))
    ];
  });
  // `v` normally opens the active request. When other file edits are already parked, it opens the
  // held transaction instead, keeping every write behind its approval while showing the full set.
  const transactionRows: ReadonlyArray<ApprovalDetailRow & { readonly main?: true }> = transactionViewAvailable
    ? [...requestViewRows, { text: "— more pending file changes —", tone: "hunk" as const }, ...pendingRows]
    : requestViewRows;
  const transactionViewOpen = viewScope === "transaction" && transactionViewAvailable;
  fullViewAvailableRef.current = (transactionViewAvailable || plan.anythingHidden || !plan.warningVisible) && !browserLoginTakeover;
  const fullViewRows = transactionViewOpen ? transactionRows : requestViewRows;
  // Measure the exact page (including its actual position string), not a maximum
  // digit-count estimate. Every entry below is painted as its own Text node.
  const viewHeadline = transactionViewOpen ? "Review all pending file changes" : plan.tier === "full" ? displayHeadline.full : displayHeadline.short;
  const viewDecision = openedFor.current === undefined || openedFor.current === "read" || !opts.includes(openedFor.current) ? "once" : openedFor.current;
  const requiredRows = requestViewRows.flatMap((row, index) => !isEdit || row.main === true
    || row.tone === "add" || row.tone === "del" || row.tone === "note" ? [index] : []);
  const viewYes = (rowsShown: number): string => {
    const from = viewTop ?? 0;
    const notSeen = requiredRows.filter((index) => (index < from || index >= from + rowsShown) && !editReviewRef.current.seen.has(index - metaInView)).length;
    if (readsToTheEnd && notSeen > 0) return `${APPROVAL_SHORTCUT_DIGITS[viewDecision]} shows the next lines, ${notSeen} are left`;
    const also = [
      ...(notSeen > 0 ? [`to ${notSeen} line${notSeen === 1 ? "" : "s"} you have not seen`] : []),
      ...(notShownAtAll > 0 ? [Number.isFinite(notShownAtAll) ? `to ${notShownAtAll} line${notShownAtAll === 1 ? "" : "s"} that Omega does not show` : "to a change that is too large to show"] : [])
    ];
    return `${APPROVAL_SHORTCUT_DIGITS[viewDecision]} ${labelOf(viewDecision, "short")}${also.length === 0 ? "" : `, also ${also.join(" and ")}`}`;
  };
  const viewHintFor = (rowsShown: number): string => isScriptCard
    ? `${viewNote !== undefined ? `${viewNote} · ` : ""}${takesKeys ? "a approve · d deny · " : ""}${APPROVAL_FULL_VIEW_HINT}`
    : [viewNote ?? (pressed !== undefined ? keyArrivedNotice(typed.pressed!, labelOf(pressed, "short"), panelWidth, draftNow().trim().length === 0) : refusal ?? "Nothing has run yet"),
      ...(opts.includes("once") ? [viewYes(rowsShown)] : []), "Space shows more", "Esc back"].join(" · ");
  const viewLabel = transactionViewOpen
    ? "pending file changes"
    : isEdit ? (plan.notPreviewed > 0 ? "the change as previewed" : "the whole change") : "the whole request";
  const page = (count: number, small: boolean, isBare = false) => {
    const start = viewTop === undefined ? 0 : Math.max(0, Math.min(viewTop, Math.max(0, fullViewRows.length - count)));
    const end = Math.min(fullViewRows.length, start + count);
    const viewHint = viewHintFor(end - start);
    const counted = `${start + 1}-${end} of ${fullViewRows.length}`;
    const position = small ? isBare ? counted : `${counted}, ${isScriptCard ? viewNote ?? smallViewHint(end === fullViewRows.length) : viewHint}`
      : `${viewLabel} · lines ${start + 1}–${end} of ${fullViewRows.length}`;
    const chrome = [...(small ? [] : [viewHeadline]), ...(hidden ? [APPROVAL_HIDDEN_TEXT_WARNING] : []),
      ...(maskedSpanCount > 0 ? [formatApprovalMaskedNotice(maskedSpanCount)] : []),
      ...(originLine !== undefined && !(small && ownChat) ? [originLine] : []), ...(executionTargetLine !== undefined ? [executionTargetLine] : []), ...standingLines, position, ...(small ? [] : [viewHint])];
    const body = fullViewRows.slice(start, start + count);
    const fits = panelWidth >= 7 && (small ? 0 : 2) + chrome.reduce((sum, text) => sum + wrappedRows(text, inner), 0)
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
  const wholeView = viewRowsIn(false);
  const smallView = wholeView < Math.min(FULL_VIEW_ROWS, fullViewRows.length);
  const smallRows = smallView ? viewRowsIn(true) : 0;
  // Where the long line would leave no row for the text, there is only the count.
  const isBare = smallView && smallRows === 0;
  const viewRows = isBare ? viewRowsIn(true, true) : smallView ? smallRows : wholeView;
  const viewPage = page(viewRows, smallView, isBare);
  const viewStart = viewPage.start;
  fullViewSizeRef.current = { total: fullViewRows.length, page: viewRows, unseen: () => requiredRows.find((index) => !editReviewRef.current.seen.has(index - metaInView)) };
  // Row identities are positional, counted from the first row of the request; the rows above it are -1, -2 and so on. Same-looking additions and revisits never
  // stand in for an unseen continuation. Authority and width changes reset them.
  const readMeta = JSON.stringify(layoutInput.readMeta);
  const reviewKey = useMemo(
    () => JSON.stringify([request.id, request.command, request.origin, request.detail, request.takeover, plan.bodyWidth, readMeta]),
    [request, plan.bodyWidth, readMeta]
  );
  if (editReviewRef.current.key !== reviewKey) {
    editReviewRef.current = { key: reviewKey, seen: new Set(), allowed: false, read: false };
  }
  const review = editReviewRef.current;
  // What a key decides on is on the terminal first: the highlight, the typed text, a notice, and the rows the review below counts as seen. Frames wait their turn on a slow screen; these do not.
  const shownRows = viewTop === undefined ? plan.body.map((row) => row.text).join("\n") : `${viewStart}+${viewRows}`;
  usePaintAtOnce(JSON.stringify([reviewKey, shownRows, sel, typed, refusal, viewNote]));
  useLayoutEffect(() => {
    if (review.shown !== shownRows) {
      review.shown = shownRows;
      // While the window goes on changing its size, frames wait and some never come: only the rows of the last one count.
      if (paintPending()) review.before = undefined;
      else review.seen = new Set((review.before ??= review.seen));
    }
    drawnViewRef.current = viewTop === undefined ? undefined : { top: viewStart, rows: viewRows };
    if (viewTop !== undefined && viewPage.fits && openedFor.current !== undefined) openedAt.current ??= Date.now();
    paintFitsRef.current = viewTop === undefined ? plan.paintFits : viewPage.fits;
    warningVisibleRef.current = (!hidden && maskedSpanCount === 0) || paintFitsRef.current;
    if (viewTop !== undefined && viewPage.fits) {
      for (const index of requiredRows) {
        if (index >= viewStart && index < viewStart + viewRows) review.seen.add(index - metaInView);
      }
    } else if (viewTop === undefined && plan.paintFits) {
      if (!plan.metaHidden) metaRows.forEach((_, index) => review.seen.add(index - metaRows.length));
      if (isEdit) {
        for (const index of requiredRows) {
          if (index >= metaInView && (fullViewRows[index]!.main === true ? plan.overflow === 0 : !plan.hidesChanges)) review.seen.add(index - metaInView);
        }
      } else if (!plan.anythingHidden) {
        for (const index of requiredRows) review.seen.add(index - metaInView);
      }
    }
    review.read = requiredRows.every((index) => review.seen.has(index - metaInView));
    review.allowed = browserLoginTakeover ? plan.paintFits : plan.reviewable && plan.notPreviewed === 0 && review.read;
    setReviewAllowed((prev) => (prev === review.allowed ? prev : review.allowed));
  });

  if (viewTop !== undefined) {
    return (
      <Box width={panelWidth} {...(smallView ? {} : { borderStyle: "double" as const, borderColor: theme.warn })} backgroundColor={theme.panel} flexDirection="column" paddingX={1} flexShrink={0}>
        {smallView ? null : <Box width={inner} flexShrink={0}>
          <Text wrap="wrap"><Text bold color={theme.warn}>{wrapApprovalText(viewHeadline, inner).join("\n")}</Text></Text>
        </Box>}
        {hidden ? <Box width={inner} flexShrink={0}><Text color={theme.warn} wrap="wrap">{wrapApprovalText(APPROVAL_HIDDEN_TEXT_WARNING, inner).join("\n")}</Text></Box> : null}
        {maskedSpanCount > 0 ? <Box width={inner} flexShrink={0}><Text color={theme.warn} wrap="wrap">{wrapApprovalText(formatApprovalMaskedNotice(maskedSpanCount), inner).join("\n")}</Text></Box> : null}
        {originLine !== undefined && !(smallView && ownChat) ? <Box width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(originLine, inner).join("\n")}</Text></Box> : null}
        {executionTargetLine !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(executionTargetLine, inner).join("\n")}</Text></Box> : null}
        {standingLines.map((line) => <Box key={line} width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(line, inner).join("\n")}</Text></Box>)}
        <Box width={inner} flexShrink={0}>
          <Text color={theme.dim}>{wrapApprovalText(viewPage.position, inner).join("\n")}</Text>
        </Box>
        <Box flexDirection="column" paddingLeft={1} width={inner} flexShrink={0}>
          {fullViewRows.slice(viewStart, viewStart + viewRows).map((row, i) => (
            <Text key={`view-${viewStart + i}`} color={row.main === true ? textOnCard(theme) : toneColor(row.tone)}>{wrapApprovalText(row.text || " ", plan.bodyWidth).join("\n")}</Text>
          ))}
        </Box>
        {smallView ? null : <Box width={inner} flexShrink={0}>
          <Text color={theme.dim} wrap="wrap">{wrapApprovalText(viewPage.viewHint, inner).join("\n")}</Text>
        </Box>}
      </Box>
    );
  }

  const chrome = plan.chrome;
  const paintColor = (tone: (typeof plan.body)[number]["tone"]): string => tone === "main" ? textOnCard(theme)
    : tone === "label" ? theme.dim : tone === "muted" ? theme.muted : tone === "warning" ? theme.warn : toneColor(tone);
  return (
    <Box width={panelWidth} {...(chrome.border ? { borderStyle: "double" as const, borderColor: theme.warn } : {})} backgroundColor={theme.panel} flexDirection="column" paddingX={1} flexShrink={0}>
      {chrome.headline !== undefined ? <Box width={inner} flexShrink={0}><Text bold color={theme.warn} wrap="wrap">{wrapApprovalText(chrome.headline, inner).join("\n")}</Text></Box> : null}
      {chrome.warning !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.warn} wrap="wrap">{wrapApprovalText(chrome.warning, inner).join("\n")}</Text></Box> : null}
      {chrome.wait !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(chrome.wait, inner).join("\n")}</Text></Box> : null}
      {chrome.meta.map((line, i) => <Box key={`meta-${i}`} width={inner} flexShrink={0}><Text color={theme.dim}>{wrapApprovalText(line, inner).join("\n")}</Text></Box>)}
      <Box flexDirection="column" paddingLeft={1} marginTop={chrome.margin} width={inner} flexShrink={0}>
        {plan.body.map((row, i) => <Text key={`body-${i}`} color={paintColor(row.tone)}>{wrapApprovalText(row.text || " ", plan.bodyWidth).join("\n")}</Text>)}
      </Box>
      <Box marginTop={chrome.margin} flexDirection="column" width={inner} flexShrink={0}>
        {chrome.pillGroups.map((group, groupIndex) => (
          <Box key={`pills-${groupIndex}`} width={inner} flexShrink={0}>
            <Text>{group.map((index) => <Text key={opts[index]} color={shownSel === index ? theme.warn : theme.muted} inverse={shownSel === index} bold={shownSel === index}>{wrapApprovalText(chrome.pills[index]!, inner).join("\n")}</Text>)}</Text>
          </Box>
        ))}
      </Box>
      {chrome.gloss !== undefined ? <Box width={inner} flexShrink={0}>
        <Text color={visibleError !== undefined ? theme.danger : notice !== undefined ? theme.warn : theme.muted} wrap="wrap">{wrapApprovalText(chrome.gloss, inner).join("\n")}</Text>
      </Box> : null}
      <Box marginTop={chrome.margin} flexDirection="column" width={inner} flexShrink={0}>
        {chrome.footer !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim} wrap="wrap">{wrapApprovalText(chrome.footer, inner).join("\n")}</Text></Box> : null}
        {chrome.tip !== undefined ? <Box width={inner} flexShrink={0}><Text color={theme.dim} wrap="wrap">{wrapApprovalText(chrome.tip, inner).join("\n")}</Text></Box> : null}
      </Box>
    </Box>
  );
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
interface EditReview {
  key: string;
  seen: Set<number>;
  /** Nothing is left out, so one yes is enough. */
  allowed: boolean;
  /** Every row that Omega can show was on the terminal. */
  read: boolean;
  /** The rows that the last render drew. */
  shown?: string;
  /** What was seen before the window began to change its size. */
  before?: Set<number> | undefined;
}

/** How long the whole text stands there before a yes to it counts: who pressed twice did not see it. */
const OPENED_FOR_MS = 1_000;

/** A key this close behind another one is one of a row, or one that is held down. */
const KEY_OF_ITS_OWN_MS = 500;

/** Lines of the change that Omega leaves out of its own preview, and that nothing here can show; infinite when it shows none of them. */
function linesNotShownAtAll(request: TuiApprovalRequest): number {
  if (request.kind !== "file_edit" || request.detail === undefined) return 0;
  if (/^@@ rewrites the file · \d+ → \d+ lines \(too large to diff here\) @@$/u.test(request.detail)) return Number.POSITIVE_INFINITY;
  return splitApprovalPreviewCap(request.detail).notPreviewed;
}

import { splitApprovalPreviewCap } from "./approval-card-text.js";
import { msSince } from "../typing-pause.js";
import { approvalScriptFooterHint } from "./approval-script-compact.js";
import { asAnswerKey, lastAnsweringKey, missedAnswerKey } from "../terminal-input-guard.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";
import { SaidNo } from "./said-no.js";
import { smallViewHint } from "./approval-card-small.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { ASKED_FOR_LACK_OF_TRUST } from "../../approval-decline-copy.js";
import { textOnCard } from "../theme.js";
