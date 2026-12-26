/**
 * Turn counting for a chat transcript that may hold `/compact` summary rows (S7).
 *
 * A fold replaces the oldest turns with ONE `role: "user"` summary row. Counted as a user row, that
 * summary made a resumed 4-turn session report "3 turns restored", and `/history` (which paired rows
 * by position) labelled every reply one turn after its question. Here a summary row is a summary: it
 * carries the number of turns it folded (`omegaCompactedTurns` in the message metadata, persisted with
 * the transcript), it is not a turn itself, and the turns after it are numbered from where it ends.
 */
import type { JsonObject, Message } from "@omega/core";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { isChatPlanContextMessage } from "./plan-file.js";
import { ownField } from "../own-fields.js"; import { isGoalIterationPrompt } from "./goal-loop.js";
import { isRuntimeSteeringText, resumedConversationMessages } from "./tui/resumed-transcript.js";
import { chatFailedTurnOf, failedTurnCard } from "./session-controls.js";
import { turnFailureHeadline } from "./tui/notify-policy.js";
import type { ChatFailedTurnRecord } from "./turn-checkpoint.js";

/** Message-metadata key a `/compact` summary row stores the number of turns it folded under. */
export const COMPACTED_TURNS_METADATA_KEY = "omegaCompactedTurns";

/** True for the summary row a `/compact` fold writes (matched by its exact header). */
export function isCompactionSummaryMessage(message: Message): boolean {
  return message.role === "user" && typeof message.content === "string" && message.content.trimStart().startsWith(COMPACT_SUMMARY_HEADER);
}

/** Message-metadata key the controller tags its own user-role rows with (`steering`, `compact-summary`). */
const SYNTHETIC_TURN_METADATA_KEY = "omegaSyntheticTurn";

/** True for a user row the controller wrote itself and tagged as such. */
function isTaggedSyntheticTurn(message: Message): boolean {
  return message.metadata !== undefined && typeof ownField(message.metadata, SYNTHETIC_TURN_METADATA_KEY) === "string";
}

/**
 * True for a row that opens a turn: a user row that is neither a `/compact` summary nor a note the
 * controller wrote to the model as a user row (a steering row, which a resume hides from the user).
 * A steering row is known by its origin tag first, and by its exact header for rows saved untagged.
 */
const RUNTIME_GENERATED_ORIGINS = new Set(["runtime", "system", "gate", "steering"]);

/**
 * True for a synthetic `role: "user"` row written by the controller (steering notes, completion
 * gates, or `/compact` summaries), identified by origin metadata or exact steering headers.
 */
export function isRuntimeGeneratedUserMessage(message: Message): boolean {
  if (message.role !== "user") return false;
  if (isCompactionSummaryMessage(message) || isChatPlanContextMessage(message) || isTaggedSyntheticTurn(message)) return true;
  if (message.metadata !== undefined) {
    if (ownField(message.metadata, "runtimeContinuation") === true || ownField(message.metadata, "steering") === true) {
      return true;
    }
    const origin = ownField(message.metadata, "origin");
    if (typeof origin === "string" && RUNTIME_GENERATED_ORIGINS.has(origin)) {
      return true;
    }
  }
  return typeof message.content === "string" && isRuntimeSteeringText(message.content);
}

/** The row `/plan run` saves for each step it runs (plan-surface.ts). */
const PLAN_STEP_ROW = /^\[plan step [^\]\n]{1,64}\] /u;

/**
 * True for a `role: "user"` row that Omega wrote: a note to the model, or the question of a turn that Omega started
 * itself (a goal iteration, a plan step). A `/compact` summary row is not a note, it has its own label.
 */
export function isNoteFromOmega(message: Message): boolean {
  if (message.role !== "user" || isCompactionSummaryMessage(message)) return false;
  return isRuntimeGeneratedUserMessage(message)
    || (typeof message.content === "string" && (isGoalIterationPrompt(message.content) || PLAN_STEP_ROW.test(message.content)));
}

export function opensTranscriptTurn(message: Message): boolean {
  if (message.role !== "user") return false;
  return !isRuntimeGeneratedUserMessage(message);
}

/** The number of turns a summary row folded, when the fold recorded it. */
export function compactedTurnsOf(message: Message): number | undefined {
  if (!isCompactionSummaryMessage(message)) return undefined;
  return message.metadata === undefined ? undefined : validCompactedTurns(ownField(message.metadata, COMPACTED_TURNS_METADATA_KEY));
}

/** A stored turn count is kept only when it is a non-negative integer. */
export function validCompactedTurns(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export interface TranscriptTurnCount {
  /** Turns present as messages (user rows that are neither summary rows nor steering rows). */
  readonly live: number;
  /** Turns folded into summary rows whose fold recorded its count. */
  readonly summarized: number;
  /** Summary rows in the transcript. */
  readonly summaries: number;
  /** Summary rows written without a recorded count (folds saved before the count was kept). */
  readonly uncountedSummaries: number;
  /** The turns in `live` that ended in a failure instead of an answer; present when there is one. */
  readonly failed?: number;
  /** The turns in `live` that hold a question and nothing after it; present when there is one. */
  readonly unanswered?: number;
  /**
   * Why the last turn failed, in the words the chat uses for that kind of failure; present when it did, and empty for a
   * failure the chat has no words for. Never the provider's own text, which can hold an address or a key.
   */
  readonly lastFailure?: string;
}

/** Counts the turns that did not end in an answer, and keeps why the last turn failed. */
function turnOutcomeCounter() {
  let failed = 0;
  let unanswered = 0;
  let open = false;
  let current: ChatFailedTurnRecord | undefined;
  const close = (): void => {
    if (current !== undefined) failed += 1;
    else if (open) unanswered += 1;
    open = false;
    current = undefined;
  };
  return {
    openTurn: (): void => {
      close();
      open = true;
    },
    reply: (failure: ChatFailedTurnRecord | undefined): void => {
      open = false;
      current = failure;
    },
    result: (): Pick<TranscriptTurnCount, "failed" | "unanswered" | "lastFailure"> => {
      const last = current;
      close();
      return {
        ...(failed > 0 ? { failed } : {}),
        ...(unanswered > 0 ? { unanswered } : {}),
        ...(last !== undefined ? { lastFailure: turnFailureHeadline(failedTurnCard(last)) } : {})
      };
    }
  };
}

export function countTranscriptTurns(history: readonly Message[]): TranscriptTurnCount {
  const outcomes = turnOutcomeCounter();
  let live = 0;
  let summarized = 0;
  let summaries = 0;
  let uncountedSummaries = 0;
  for (const message of history) {
    if (isCompactionSummaryMessage(message)) {
      summaries += 1;
      const folded = compactedTurnsOf(message);
      if (folded === undefined) uncountedSummaries += 1;
      else summarized += folded;
    } else if (opensTranscriptTurn(message)) {
      live += 1;
      outcomes.openTurn();
    } else if (message.role === "assistant" && live > 0) {
      outcomes.reply(chatFailedTurnOf(message));
    }
  }
  return { live, summarized, summaries, uncountedSummaries, ...outcomes.result() };
}

/**
 * Turns a span to be folded covers: its own turns plus the turns earlier summaries in it hold.
 * Undefined when the span holds a summary saved without its count, so the total is not known.
 */
export function turnsFoldedBy(toSummarize: readonly Message[]): number | undefined {
  const count = countTranscriptTurns(toSummarize);
  return count.uncountedSummaries > 0 ? undefined : count.live + count.summarized;
}

/** The metadata a new summary row carries for the span it folds (no count when the total is not known). */
export function compactionSummaryMetadata(toSummarize: readonly Message[]): JsonObject {
  const folded = turnsFoldedBy(toSummarize);
  return folded === undefined ? {} : { [COMPACTED_TURNS_METADATA_KEY]: folded };
}

/**
 * The user-visible turn count in words: `2 turns restored, 2 summarized` after a fold, `4 turns
 * restored` with no fold. A summary saved without its count is named, not guessed. A turn without an
 * answer is counted apart: `1 turn restored, 1 failed, 1 unanswered; the last turn failed: <reason>`.
 */
export function formatTranscriptTurnCount(count: TranscriptTurnCount, verb: string): string {
  const answered = answeredTurns(count);
  return `${answered} ${answered === 1 ? "turn" : "turns"} ${verb}${failedTurnsSuffix(count)}`;
}

/** The turns that ended in an answer. */
export function answeredTurns(count: TranscriptTurnCount): number {
  return count.live - (count.failed ?? 0) - (count.unanswered ?? 0);
}

/** What follows the answered turns: the failed and the unanswered ones, the summaries, and why the last turn failed. */
export function failedTurnsSuffix(count: TranscriptTurnCount): string {
  const failed = count.failed === undefined ? "" : `, ${count.failed} failed`;
  const unanswered = count.unanswered === undefined ? "" : `, ${count.unanswered} unanswered`;
  const reason = count.lastFailure?.replace(/\.$/u, ""); // more text follows it
  const last = reason === undefined ? "" : `; the last turn failed${reason === "" ? "" : `: ${reason}`}`;
  return `${failed}${unanswered}${summarizedTurnsSuffix(count)}${last}`;
}

/** The JSON fields a resume receipt carries for turns without an answer. Its turn count includes them, as before. */
export function failedTurnsFields(count: TranscriptTurnCount): { failedTurns?: number; unansweredTurns?: number; lastFailure?: string } {
  return {
    ...(count.failed !== undefined ? { failedTurns: count.failed } : {}),
    ...(count.unanswered !== undefined ? { unansweredTurns: count.unanswered } : {}),
    ...(count.lastFailure !== undefined ? { lastFailure: count.lastFailure } : {})
  };
}

/** What follows a turn count when the transcript holds summaries: `, 2 summarized`, or `""` with none. */
export function summarizedTurnsSuffix(count: TranscriptTurnCount): string {
  if (count.summaries === 0) return "";
  if (count.uncountedSummaries === 0) return `, ${count.summarized} summarized`;
  return count.summarized > 0
    ? `, ${count.summarized} summarized plus a summary of earlier turns`
    : ", plus a summary of earlier turns";
}

/**
 * The JSON fields a receipt carries for summary rows: `summarizedTurns` (counted turns), and
 * `uncountedSummaries` when a summary was saved without its count. Empty with no summary row.
 */
export function summarizedTurnsFields(count: TranscriptTurnCount): { summarizedTurns?: number; uncountedSummaries?: number } {
  if (count.summaries === 0) return {};
  return count.uncountedSummaries > 0
    ? { summarizedTurns: count.summarized, uncountedSummaries: count.uncountedSummaries }
    : { summarizedTurns: count.summarized };
}

export interface TranscriptRowTurn {
  /** `turn` for a message row, `summary` for a `/compact` summary row. */
  readonly kind: "turn" | "summary";
  /** The turn a message row belongs to (its question's turn). Absent on a summary row. */
  readonly turn?: number;
  /** The turns a summary row stands in for, when its fold recorded the count. */
  readonly fromTurn?: number;
  readonly toTurn?: number;
}

/**
 * The turn each row belongs to, as the user sees it: a user row opens the next turn, a reply (or a
 * tool row, or a steering row) belongs to the turn of the question before it, and a summary row
 * covers the turns it folded, so the row after it is numbered from the end of that span.
 */
export function transcriptRowTurns(history: readonly Message[]): TranscriptRowTurn[] {
  let current = 0;
  return history.map((message) => {
    if (isCompactionSummaryMessage(message)) {
      const folded = compactedTurnsOf(message);
      if (folded === undefined || folded === 0) return { kind: "summary" };
      const fromTurn = current + 1;
      current += folded;
      return { kind: "summary", fromTurn, toTurn: current };
    }
    if (opensTranscriptTurn(message)) current += 1;
    return { kind: "turn", turn: Math.max(1, current) };
  });
}

/**
 * A persisted conversation as the full-screen TUI repaints it: each `/compact` summary row
 * is labelled by the turns it folded and carries their count, so every resume notice counts turns.
 */
export function resumedTranscriptMessages(messages: readonly Message[]): ReturnType<typeof resumedConversationMessages> {
  const rows = transcriptRowTurns(messages).map((row, index) => {
    const foldedTurns = compactedTurnsOf(messages[index]!);
    return foldedTurns === undefined ? row : { ...row, foldedTurns };
  });
  return resumedConversationMessages(messages, rows);
}

/**
 * The turns a repainted transcript holds, counted the way `--no-tui` and `/history` count them
 *: each user row is a turn, a summary row adds the turns its fold recorded, and a summary
 * saved without that count is named apart. A summary row is not a turn of its own.
 */
export function resumedTurnCount(messages: readonly import("./tui/types.js").TuiMessage[]): TranscriptTurnCount {
  const outcomes = turnOutcomeCounter();
  let live = 0;
  let summarized = 0;
  let summaries = 0;
  let uncountedSummaries = 0;
  for (const message of messages) {
    const summary = message.compactionSummary;
    if (summary !== undefined) {
      summaries += 1;
      if (summary.turns === undefined) uncountedSummaries += 1;
      else summarized += summary.turns;
    } else if (message.role === "user") {
      live += 1;
      outcomes.openTurn();
    } else if ((message.role === "assistant" || message.failedTurn !== undefined) && live > 0) {
      // A failed turn is repainted as a card, a system row that carries its record.
      outcomes.reply(message.failedTurn);
    }
  }
  return { live, summarized, summaries, uncountedSummaries, ...outcomes.result() };
}

/**
 * The tail of a repainted transcript a resume paints (S5): at most `limit` rows, starting on a
 * row that opens a turn (a user row or a summary row), so the notice can name the painted rows in turns.
 * With no turn opening inside the last `limit` rows, the plain last `limit` rows are painted.
 */
export function resumedTranscriptTail<T extends import("./tui/types.js").TuiMessage>(messages: readonly T[], limit: number): readonly T[] {
  if (messages.length <= limit) return messages;
  const tail = messages.slice(-limit);
  const start = tail.findIndex((message) => message.role === "user" || message.compactionSummary !== undefined);
  return start <= 0 ? tail : tail.slice(start);
}
