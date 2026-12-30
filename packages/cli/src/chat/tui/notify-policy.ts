/**
 * W1-04 — turn-completion notification policy (task-loop G9 / long-tasks GAP2 v1).
 *
 * Pure decision: given what a turn actually did (elapsed time, tool calls) or a pending approval,
 * decide whether to ping the terminal and with exactly what copy. The policy never writes escape
 * sequences itself — the caller feeds the decision to `notifyTerminal` (notify.ts), whose builders
 * sanitize every payload. Preview/headline text is additionally flattened to one line here through
 * the SAME sanitizer rule (`replaceControlCharsWithSpaces`), so a multi-line reply reads as one
 * OSC-9 message instead of dying at the first newline.
 *
 * Defaults (DESIGN.md P1): a turn notifies when it ran ≥10s or used ≥1 tool; approvals always
 * notify and keep priority (bell + "● Omega — action required" title — same copy as the live
 * approval site). Completion/failure ring the bell only for a long turn in a terminal that shows no desktop
 * notification: there nothing else could tell. While the terminal has the focus only an approval notifies.
 * A title set from a decision goes stale the moment the user returns, so the caller resets the
 * title on the next input (`resetTerminalTitle`, notify.ts).
 *
 * W2-15 extends the same policy with three more event kinds — lane-settled (a background lane
 * finished/failed), schedule-fired (a scheduled task's prompt just ran), merge-pending (done lane
 * work parked in a worktree, waiting for /merge-task review) — and per-event toggles. The toggles
 * are DATA passed in by the caller (persisted by notify-sinks.ts); an event whose toggle is off
 * decides to nothing. Every kind defaults ON; a lane the operator cancelled stays silent (a cancel
 * is operator-initiated — they are at the keyboard).
 */
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { knownTurnFailureHeadline } from "../turn-failure-headlines.js";
import { LANE_STALL_NOTICE_MS } from "../lane-attention.js";
import { fileOfAddress } from "./answer-files.js";
import { visibleInlineText } from "./markdown-format.js";

/** Every notify-worthy event kind, in the order `/notifications` lists the toggles. */
export const NOTIFY_EVENT_KINDS = [
  "turn-complete",
  "turn-failed",
  "approval",
  "lane-settled",
  "schedule-fired",
  "merge-pending"
] as const;

export type NotifyEventKind = (typeof NOTIFY_EVENT_KINDS)[number];

/** Per-event on/off switches. Missing keys mean ON — the toggles only ever narrow delivery. */
export type NotifyEventToggles = Readonly<Partial<Record<NotifyEventKind, boolean>>>;

/** An event kind is enabled unless its toggle is explicitly false. Pure. */
export function notifyEventEnabled(kind: NotifyEventKind, toggles?: NotifyEventToggles): boolean {
  return toggles?.[kind] !== false;
}

/** A turn ran "long" (walk-away territory) at or past this elapsed time. */
export const LONG_TURN_NOTIFY_MS = 10_000;

/** Notification text is clipped to this many characters (first-80-chars rule from the design). */
export const NOTIFY_PREVIEW_CHARS = 80;

export type TuiNotifyEvent =
  | {
      readonly kind: "turn-complete";
      readonly elapsedMs: number;
      readonly toolCalls: number;
      /** This turn's settled reply text ("" when the turn produced none) — clipped to a preview. */
      readonly replyPreview: string;
      /** Agents still working beside the chat when this foreground turn settles (OpenClaw #232188: never claim finished). */
      readonly runningAgents?: number;
    }
  | {
      readonly kind: "turn-failed";
      readonly elapsedMs: number;
      readonly toolCalls: number;
      /** Classified one-line cause (see `turnFailureHeadline`), never the raw provider dump. */
      readonly headline: string;
    }
  | {
      readonly kind: "approval";
      readonly command: string;
      /** Original request provenance survives clipped or sanitized command previews. */
      readonly hasHiddenControlCharacters?: boolean;
      /** Requesting subagent/swarm member name when an agent asks for approval. */
      readonly agentName?: string;
    }
  | {
      /** W2-15 — a background lane settled (done/failed; a cancelled lane never notifies). */
      readonly kind: "lane-settled";
      readonly laneId: string;
      /** `waiting`: its workflow waits for a reply of yours. `stalled`: nothing was heard of it for some minutes. Both once. */
      readonly status: "done" | "failed" | "cancelled" | "waiting" | "stalled";
      /** The lane's task text — clipped to a preview. */
      readonly task: string;
    }
  | {
      /** W2-15 — a scheduled task fired (its prompt is running as a real turn). */
      readonly kind: "schedule-fired";
      readonly taskId: string;
      readonly prompt: string;
    }
  | {
      /** W2-15 — done lane work is parked in its worktree awaiting `/merge-task <id>` review. */
      readonly kind: "merge-pending";
      readonly taskId: string;
    };

/** What to emit — shaped to feed `notifyTerminal` (notify.ts) directly. */
export interface TuiNotifyDecision {
  readonly message: string;
  readonly title?: string;
  readonly bell: boolean;
}

/** Where a notification would arrive. What is left out is not known, and changes nothing. */
export interface NotifyPlace {
  /** The terminal shows desktop notifications (OSC 9). */
  readonly showsNotices?: boolean;
  /** The terminal has the focus: the person sees the chat. */
  readonly isFocused?: boolean;
}

/**
 * Decide whether an event warrants a terminal notification, and with what copy.
 * Returns undefined for a quick, tool-less turn (the user never left), a cancelled lane
 * (operator-initiated), or any event whose W2-15 toggle is off.
 */
export function decideTurnNotification(
  event: TuiNotifyEvent,
  toggles?: NotifyEventToggles,
  place: NotifyPlace = {}
): TuiNotifyDecision | undefined {
  if (!notifyEventEnabled(event.kind, toggles)) {
    return undefined;
  }
  // Whoever looks at the chat sees what ended there. A question still notifies: the work stands still until it has an answer.
  if (place.isFocused === true && event.kind !== "approval") {
    return undefined;
  }
  if (event.kind === "approval") {
    // Priority + bell, unchanged from the K7 approval notification (live-controller's confirm site).
    const who = event.agentName !== undefined ? oneLinePreview(sanitizeExternalTerminalText(event.agentName)) : "";
    const subject = who.length > 0 ? `Omega (${who})` : "Omega";
    return {
      message: `${event.hasHiddenControlCharacters === true || hasHiddenApprovalText(event.command) ? `${APPROVAL_HIDDEN_TEXT_WARNING} · ` : ""}${subject} needs approval: ${sanitizeExternalTerminalText(event.command)}`,
      title: "● Omega — action required",
      bell: true
    };
  }
  if (event.kind === "lane-settled") {
    if (event.status === "cancelled") {
      return undefined; // the operator cancelled it — they're at the keyboard
    }
    const preview = oneLinePreview(event.task);
    if (event.status === "waiting" || event.status === "stalled") {
      const what = event.status === "waiting" ? "needs your reply" : `is stalled, nothing heard for ${LANE_STALL_NOTICE_MS / 60_000} minutes`;
      return {
        message: `Omega — background ${oneLinePreview(event.laneId)} ${what}${preview.length > 0 ? `: ${preview}` : ""}`,
        // It goes no further without you, as with an approval.
        ...(event.status === "waiting" ? { title: "● Omega — action required", bell: true } : { bell: false })
      };
    }
    return {
      message: `Omega — background ${oneLinePreview(event.laneId)} ${event.status}${preview.length > 0 ? `: ${preview}` : ""}`,
      bell: false
    };
  }
  if (event.kind === "schedule-fired") {
    const preview = oneLinePreview(event.prompt);
    return {
      message: preview.length > 0 ? `Omega — schedule fired: ${preview}` : "Omega — schedule fired",
      bell: false
    };
  }
  if (event.kind === "merge-pending") {
    // Copy is true: merge-pending is only raised for done work in a worktree, and `/merge-task <id>`
    // is the real review command (background-lane-surface.ts).
    const id = oneLinePreview(event.taskId);
    return {
      message: `Omega — merge pending: ${id} finished in its worktree — review with /merge-task ${id}`,
      bell: false
    };
  }
  if (event.elapsedMs < LONG_TURN_NOTIFY_MS && event.toolCalls < 1) {
    return undefined;
  }
  const bell = place.showsNotices === false && event.elapsedMs >= LONG_TURN_NOTIFY_MS;
  if (event.kind === "turn-complete") {
    const preview = oneLinePreview(wordsOf(event.replyPreview));
    if (event.runningAgents !== undefined && event.runningAgents > 0) {
      const still = event.runningAgents === 1 ? "1 agent still works" : `${event.runningAgents} agents still work`;
      return {
        message: preview.length > 0 ? `Omega — ${still}: ${preview}` : `Omega — ${still}`,
        bell: false
      };
    }
    return {
      message: preview.length > 0 ? `Omega — finished: ${preview}` : "Omega — finished",
      title: "✶ Omega — done",
      bell
    };
  }
  const headline = oneLinePreview(event.headline);
  return {
    // No title on failure: the transcript owns the full classified error + fix; the OSC-9 line
    // just pulls you back. (Design P1 shows failure as message-only.)
    message: headline.length > 0 ? `Omega — turn failed: ${headline}` : "Omega — turn failed",
    bell
  };
}

/**
 * The one-line cause for a failure notification, derived from the transcript's decorated error.
 * Only an exact fixed classified headline supplies a cause. Unclassified failures use the existing
 * generic notification; raw details, the action and the TUI code never belong in the notification.
 */
export function turnFailureHeadline(decoratedError: string): string {
  const headline = knownTurnFailureHeadline(decoratedError.split("\n")[0] ?? "");
  return headline?.replace(/^Message failed:\s*/, "").trim() ?? "";
}

/** Enough for the preview, and no long answer is read for it. */
const PREVIEW_SOURCE_CHARS = 2_000;

/** The words of an answer without the marks of Markdown: a link by its label, a file by its name. */
function wordsOf(reply: string): string {
  const plain = reply
    .slice(0, PREVIEW_SOURCE_CHARS)
    .replace(/^[ \t]*(?:```.*|#{1,6} +|[-*+] +|> ?)/gmu, "")
    .replace(/\[([^\]\n]{1,300})\]\(([^)\n]{1,1000})\)/gu, (_link, label: string, address: string) => fileOfAddress(address) ?? label);
  return visibleInlineText(plain);
}

/** Flatten to one clean line (shared sanitizer rule) and clip to the first 80 chars (+ "…"). */
function oneLinePreview(text: string): string {
  const flat = replaceControlCharsWithSpaces(text).replace(/ {2,}/g, " ").trim();
  if (flat.length <= NOTIFY_PREVIEW_CHARS) {
    return flat;
  }
  return `${flat.slice(0, NOTIFY_PREVIEW_CHARS).trimEnd()}…`;
}
