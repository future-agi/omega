/**
 * Turn counting for a chat transcript that may hold `/compact` summary rows (S7).
 *
 * A fold replaces the oldest turns with ONE `role: "user"` summary row. Counted as a user row, that
 * summary made a resumed 4-turn session report "3 turns restored", and `/history` (which paired rows
 * by position) labelled every reply one turn after its question. Here a summary row is a summary: it
 * carries the number of turns it folded (`omegaCompactedTurns` in the message metadata, persisted with
 * the transcript), it is not a turn itself, and the turns after it are numbered from where it ends.
 */
import type { JsonObject, Message, RunInput } from "@omega/core";
import { providerFailureWords } from "./auth-error-hint.js";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { isChatPlanContextMessage } from "./plan-file.js";
import { ownField } from "../own-fields.js";
import { typedWords } from "./steer-delivery.js";
import { isPaintedMessage, isRuntimeSteeringText, resumedConversationMessages, isEndOfTurnRow, wasTakenForSteering } from "./tui/resumed-transcript.js"; import { isWithoutAnswer } from "./turn-work-done.js";
import { chatFailedTurnOf } from "./session-controls.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import type { ChatFailedTurnRecord } from "./turn-checkpoint.js";
import { FINISHED_STEPS_METADATA_KEY, joinedSteps } from "./finished-steps.js";
import { doneRow } from "./turn-work.js";

/** Message-metadata key a `/compact` summary row stores the number of turns it folded under. */
export const COMPACTED_TURNS_METADATA_KEY = "omegaCompactedTurns";

/** True for the summary row a `/compact` fold writes (matched by its exact header). */
export function isCompactionSummaryMessage(message: Message): boolean {
  return message.role === "user" && typeof message.content === "string" && message.content.trimStart().startsWith(COMPACT_SUMMARY_HEADER);
}

/** Message-metadata key the chat tags the user-role rows with that the user did not write (`steering`, `scheduled`, ...). */
const SYNTHETIC_TURN_METADATA_KEY = "omegaSyntheticTurn";

/** Message-metadata key for the part of a row or of a run's input the user said, when the chat added more to it. */
const USER_SPAN_METADATA_KEY = "omegaUserSpan";

/** Tags of rows that open a turn all the same: the user, a schedule or a plan started it with a text of the chat's or of a model's. */
const TURN_OPENING_TAGS: ReadonlySet<string> = new Set(["background-merge", "scheduled", "plan-step", "agent-message", "goal-round", "swarms-ended"]);

/** The first words of the texts the chat sends or stores as a user row and that hold another agent's or a model's words. */
const WRITTEN_BY_THE_CHAT: readonly (readonly [tag: string, opening: RegExp])[] = [
  ["background-merge", /^Review this background-lane artifact and decide whether to apply it\.\n\nRules:\n/u],
  ["plan-step", /^(?:\[plan step [^\]\n]+\] |Execute ONLY this step of the plan, then stop:\n)/u],
  ["agent-message", /^(?:Continue background [^\n]+ lane [^\n]+\.\nFollow-up from the main chat agent:\n|\[steering → background lane [^\]\n]+\] A follow-up from the main chat agent )/u],
  ["swarms-ended", /^The swarms that worked beside the chat have ended\. What they found stands in front of this\. /u],
  ["goal-round", /^Continue the standing objective: [\s\S]+\n\nThis is autonomous iteration \d+(?: of at most \d+)?\. /u],
];

/** The first round of a `/goal` (goal-loop.ts `goalIterationPrompt`): the objective is the user's, the rest is the loop's. */
const GOAL_START = /^(Standing objective: )([\s\S]+)\n\nThis is autonomous iteration \d+(?: of at most \d+)?\. /u;
const GOAL_ROUND = /^Continue the standing objective: ([\s\S]+)\n\nThis is autonomous iteration \d+(?: of at most \d+)?\. /u;

/** Classifies a `/goal` loop prompt stored as a user row so UI surfaces never show internal loop scaffolding as user words. */
export function goalPromptKind(
  text: string,
): { readonly kind: "start" | "round"; readonly objective: string } | undefined {
  const start = GOAL_START.exec(text);
  if (start !== null) return { kind: "start", objective: start[2]! };
  const round = GOAL_ROUND.exec(text);
  if (round !== null) return { kind: "round", objective: round[1]! };
  return undefined;
}

/** The tag a user row was stored with, when it has one. A message of the person that an earlier version tagged as a note has none. */
export function syntheticTurnTag(message: Message): string | undefined {
  const tag = message.metadata === undefined ? undefined : ownField(message.metadata, SYNTHETIC_TURN_METADATA_KEY);
  if (tag === "steering" && typeof message.content === "string" && wasTakenForSteering(message.content)) return undefined;
  return typeof tag === "string" ? tag : undefined;
}

/** True for a note the controller wrote itself and tagged as such; it belongs to the turn before it. */
function isTaggedSyntheticTurn(message: Message): boolean {
  const tag = syntheticTurnTag(message);
  return tag !== undefined && !TURN_OPENING_TAGS.has(tag);
}

/**
 * Tags a user row the user did not write, so that the runtime does not take it for the user's word: with `tag` when the
 * caller knows where it comes from (a scheduled prompt can hold any text), else by the exact words the chat opens such a
 * row with. The latter also covers rows an older version saved without a tag. The first round of a `/goal` is the
 * user's word as far as its objective goes.
 */
export function withTurnOrigin(message: Message, tag?: unknown): Message {
  if (message.role !== "user" || typeof message.content !== "string" || syntheticTurnTag(message) !== undefined) return message;
  const text = message.content;
  const origin = typeof tag === "string" ? tag : (isCompactionSummaryMessage(message) ? "compact-summary" : isRuntimeSteeringText(text) ? "steering"
    : WRITTEN_BY_THE_CHAT.find(([, opening]) => opening.test(text))?.[0]);
  if (origin !== undefined) return { ...message, metadata: { ...(message.metadata ?? {}), [SYNTHETIC_TURN_METADATA_KEY]: origin } };
  const goal = GOAL_START.exec(text);
  return goal === null ? message : { ...message, metadata: { ...(message.metadata ?? {}), ...userSpanFields(text, goal[1]!.length, goal[2]!).metadata } };
}

/**
 * The tag of the newest user row with this `content`, for a turn that a command sends again (`/continue`, `/retry`): who
 * wrote it the first time wrote it.
 */
export function tagOfSentAgain(history: readonly Message[], content: string): string | undefined {
  const row = [...history].reverse().find((message) => message.role === "user" && message.content === content);
  return row === undefined ? undefined : syntheticTurnTag(row);
}

/**
 * The run fields that tell the runtime the same about the run's own `input`, whose stored row is `row`. What the chat
 * adds to the row for the model (the content of an `@file`, remembered facts, a frame) is not the user's word either,
 * so the fields say which part of `input` is.
 */
export function turnOriginRunFields(row: Message, input: RunInput["input"]): Pick<RunInput, "metadata"> {
  const tag = syntheticTurnTag(row);
  if (tag !== undefined) return { metadata: { [SYNTHETIC_TURN_METADATA_KEY]: tag } };
  if (typeof row.content !== "string") return {};
  const text = typeof input === "string" ? input : input.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const said = GOAL_START.exec(row.content)?.[2] ?? row.content;
  // The chat shortens a long task when it goes on with it, and an image leaves a note in the row only: as much of the
  // beginning of the user's words as `input` holds is theirs, and when it holds none of them, nothing is.
  let length = 0;
  for (let end = said.length; length < end; ) {
    const middle = Math.ceil((length + end) / 2);
    if (text.includes(said.slice(0, middle))) length = middle;
    else end = middle - 1;
  }
  const words = said.slice(0, length);
  return userSpanFields(text, text.indexOf(words), words);
}

function userSpanFields(text: string, start: number, said: string): { metadata?: JsonObject } {
  if (said === text) return {};
  return { metadata: { [USER_SPAN_METADATA_KEY]: [start, start + said.length, text.length] } };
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

/**
 * True for a `role: "user"` row that Omega wrote: a note to the model, or the question of a turn that Omega began itself (a round
 * of a goal, a step of a plan, a message between agents). The text of a schedule is the person's. A `/compact` summary has a label
 * of its own.
 */
export function isNoteFromOmega(message: Message): boolean {
  if (message.role !== "user" || isCompactionSummaryMessage(message)) return false;
  if (isRuntimeGeneratedUserMessage(message)) return true;
  if (typeof message.content !== "string") return false;
  const tag = syntheticTurnTag(message) ?? WRITTEN_BY_THE_CHAT.find(([, opening]) => opening.test(message.content as string))?.[0];
  return (tag !== undefined && tag !== "scheduled") || goalPromptKind(message.content) !== undefined;
}

export function opensTranscriptTurn(message: Message): boolean {
  if (message.role !== "user") return false;
  return !isRuntimeGeneratedUserMessage(message);
}

/** True for a user row the controller wrote to steer the model: tagged `steering`, or untagged with a steering header. */
function isSteeringRow(message: Message): boolean {
  if (message.role !== "user" || isCompactionSummaryMessage(message)) return false;
  if (message.metadata !== undefined) {
    const tag = ownField(message.metadata, SYNTHETIC_TURN_METADATA_KEY);
    if (typeof tag === "string") return tag === "steering";
  }
  return typeof message.content === "string" && isRuntimeSteeringText(message.content);
}

/**
 * Prior history for the model's next request, without the steering rows the controller raised inside
 * a turn (`[tool convergence guard]`, `[implementation completion gate]`, ...). They speak to the turn
 * that raised them; replayed later they read as stale user instructions, and a failed turn left them
 * as unanswered user rows. A steering row that opens a turn, and a `/compact` summary, are kept.
 */
export function withoutSettledSteeringRows(messages: readonly Message[]): Message[] {
  let turnOpen = false;
  return messages.filter((message) => {
    if (message.role !== "user") {
      if (message.role === "assistant") turnOpen = false;
      return true;
    }
    if (isCompactionSummaryMessage(message) || (isTaggedSyntheticTurn(message) && !isSteeringRow(message))) {
      turnOpen = false;
      return true;
    }
    if (isSteeringRow(message) && turnOpen) return false;
    turnOpen = true;
    return true;
  });
}

/** The number of turns a summary row folded, when the fold recorded it. */
export function compactedTurnsOf(message: Message): number | undefined {
  if (!isCompactionSummaryMessage(message)) return undefined;
  return message.metadata === undefined ? undefined : validCompactedTurns(ownField(message.metadata, COMPACTED_TURNS_METADATA_KEY));
}

/** The newest message of the person: its number among all of the chat, also those that a summary stands for, and its words. */
export function newestMessageOf(history: readonly Message[]): { readonly number: number; readonly text: string } | undefined {
  let number = 0;
  let newest: Message | undefined;
  for (const message of history) {
    if (isCompactionSummaryMessage(message)) number += compactedTurnsOf(message) ?? 0;
    else if (isPaintedMessage(message)) {
      number += 1;
      newest = message;
    }
  }
  return newest === undefined ? undefined : { number, text: typedWords(String(newest.content)) };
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
  /** The turns in `live` that ended without an answer because the person stopped them or left; present when there is one. */
  readonly unanswered?: number;
  /** Why the last turn failed; present when it did. */
  readonly lastFailure?: string;
  /** The same in the provider's own words; present when `lastFailure` is its raw answer. */
  readonly lastFailureWords?: string;
}

/** Counts the turns whose last assistant row is a failure card or no answer, and keeps why the last turn failed. */
function failedTurnCounter() {
  let failed = 0;
  let unanswered = 0;
  let current: ChatFailedTurnRecord | undefined;
  let isOpen = false, isBare = false; // `isBare`: no row of an answer stands behind the message
  const close = (): void => {
    if (current !== undefined) failed += 1;
    else if (isOpen) unanswered += 1;
    current = undefined;
    isOpen = false;
  };
  return {
    openTurn: () => { close(); isBare = true; },
    assistantRow: (failure: ChatFailedTurnRecord | undefined, isUnanswered = false): void => {
      current = failure;
      isOpen = isUnanswered; isBare = false;
    },
    result: (): Pick<TranscriptTurnCount, "failed" | "unanswered" | "lastFailure" | "lastFailureWords"> => {
      const last = current;
      const words = last === undefined ? undefined : providerFailureWords(last)?.replace(/[.\s]+$/u, "");
      isOpen ||= isBare; close();
      return {
        ...(failed > 0 ? { failed } : {}),
        ...(unanswered > 0 ? { unanswered } : {}),
        ...(last !== undefined ? { lastFailure: sanitizeExternalTerminalText(last.error).trim().split("\n", 1)[0]!.slice(0, 200) } : {}),
        ...(words ? { lastFailureWords: words } : {})
      };
    }
  };
}

export function countTranscriptTurns(history: readonly Message[]): TranscriptTurnCount {
  const failures = failedTurnCounter();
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
      failures.openTurn();
    } else if (message.role === "assistant" && live > 0) {
      failures.assistantRow(chatFailedTurnOf(message), typeof message.content === "string" && isWithoutAnswer(message.content));
    }
  }
  return { live, summarized, summaries, uncountedSummaries, ...failures.result() };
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
  // What the folded turns did, also a stopped one, goes on with the summary: its text need not name it.
  const steps = joinedSteps(toSummarize.map((row) => doneRow(row, () => false)));
  return {
    ...(folded === undefined ? {} : { [COMPACTED_TURNS_METADATA_KEY]: folded }),
    ...(steps === undefined ? {} : { [FINISHED_STEPS_METADATA_KEY]: steps as unknown as JsonObject }),
  };
}

/**
 * The user-visible turn count in words: `2 turns restored, 2 summarized` after a fold, `4 turns
 * restored` with no fold. A summary saved without its count is named, not guessed. A failed turn has no answer, so it
 * is counted apart: `1 turn restored, 1 failed; the last turn failed: <reason>`.
 */
export function formatTranscriptTurnCount(count: TranscriptTurnCount, verb: string): string {
  const answered = answeredTurns(count);
  return `${answered} ${answered === 1 ? "turn" : "turns"} ${verb}${failedTurnsSuffix(count)}`;
}

/**
 * `Your chat is open again: 2 messages answered, 1 failed.`: said once, whichever way it was opened. One that ended without an answer
 * says so in its place, so it is not counted here; when it is the only one, nothing is.
 */
export function openAgainLine(count: TranscriptTurnCount, title?: string, verb: "open" | "loaded" = "open"): string {
  const answered = answeredTurns(count) - (count.unanswered ?? 0);
  const others = failedTurnsSuffix(count);
  const counted = answered === 0 && others === "" && count.unanswered !== undefined ? "" : `: ${answered} ${answered === 1 ? "message" : "messages"} answered${others}`;
  return `${title === undefined ? "Your chat" : `"${title}"`} is ${verb} again${counted}.`;
}

/** The turns that did not end in a failure. */
export function answeredTurns(count: TranscriptTurnCount): number {
  return count.live - (count.failed ?? 0);
}

/** What follows the answered turns: the failed ones, the summaries, and why the last turn failed. */
export function failedTurnsSuffix(count: TranscriptTurnCount): string {
  const failed = count.failed === undefined ? "" : `, ${count.failed} failed`;
  const why = count.lastFailureWords ?? count.lastFailure;
  const last = why === undefined ? "" : `; the last turn failed${why === "" ? "" : `: ${why}`}`;
  return `${failed}${summarizedTurnsSuffix(count)}${last}`;
}

/** The JSON fields a resume receipt carries for failed turns. Its turn count includes them, as before. */
export function failedTurnsFields(count: TranscriptTurnCount): { failedTurns?: number; lastFailure?: string } {
  return {
    ...(count.failed !== undefined ? { failedTurns: count.failed } : {}),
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
export function resumedTranscriptMessages(messages: readonly Message[], isAtWorkElsewhere = false, isOpenElsewhere = false): ReturnType<typeof resumedConversationMessages> {
  const rows = transcriptRowTurns(messages).map((row, index) => {
    const foldedTurns = compactedTurnsOf(messages[index]!);
    return foldedTurns === undefined ? row : { ...row, foldedTurns };
  });
  return resumedConversationMessages(messages, rows, isAtWorkElsewhere, isOpenElsewhere);
}

/**
 * The turns a repainted transcript holds, counted the way `--no-tui` and `/history` count them
 *: each user row is a turn, a summary row adds the turns its fold recorded, and a summary
 * saved without that count is named apart. A summary row is not a turn of its own.
 */
export function resumedTurnCount(messages: readonly import("./tui/types.js").TuiMessage[]): TranscriptTurnCount {
  const failures = failedTurnCounter();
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
      failures.openTurn();
    } else if (message.role === "assistant" && live > 0) {
      failures.assistantRow(message.failedTurn);
    } else if (isEndOfTurnRow(message) && live > 0) {
      failures.assistantRow(undefined, true);
    }
  }
  return { live, summarized, summaries, uncountedSummaries, ...failures.result() };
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
