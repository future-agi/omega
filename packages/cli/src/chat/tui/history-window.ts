import { estimateMessageTokens, type Message } from "@omega/core";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import { opensTranscriptTurn } from "../transcript-turns.js";

/** As many rows go along however long they are; more of them when the room in tokens allows it ({@link roomForHistory}). */
export const MAX_LIVE_HISTORY_MESSAGES = 64;

/**
 * Return the number of oldest history entries that can be discarded from a model-context view while
 * keeping a turn boundary. The shared history is never trimmed: it is also the durable transcript and
 * the source for /history, /export, /fork, and resume.
 *
 * With `inSteps` the start stays where it is for half a window and then moves by that much, so there are up to one and a half
 * windows in view. A vendor that caches the conversation reads it from its first changed row on at the full rate, and a start
 * that moves with every message changes the first one each time.
 */
export function liveHistoryTrimStart(
  history: readonly Message[],
  maxMessages = MAX_LIVE_HISTORY_MESSAGES,
  inSteps = false,
): number {
  const limit = Math.max(2, Math.floor(maxMessages));
  if (history.length <= limit) return 0;
  const over = history.length - limit;
  const candidate = inSteps ? over - (over % Math.floor(limit / 2)) : over;
  if (candidate === 0) return 0;
  const boundary = history.findIndex(
    (message, index) => index >= candidate && opensTranscriptTurn(message),
  );
  if (boundary >= 0) return boundary;
  // A long assistant reply can extend past the candidate with no later user row. Walk back to its
  // opening turn instead of cutting that exchange in half; synthetic steer rows are not boundaries.
  for (let index = candidate; index >= 0; index -= 1) {
    if (opensTranscriptTurn(history[index]!)) return index;
  }
  // Histories made only of system/tool rows have no conversational boundary; keep the requested tail.
  return candidate;
}

/** How much of a conversation goes along, in tokens, and whether its start may move only now and then. */
export interface HistoryRoom {
  readonly tokens: number;
  readonly inSteps: boolean;
  /** What the window holds of a conversation at the very most. */
  readonly holds: number;
}

/** Read from the vendor's cache the conversation costs a tenth, elsewhere each message pays for all of it again. */
const MOST_TOKENS = { cached: 120_000, uncached: 30_000 } as const;

/**
 * The room beside a model's window: half of it stays free for what the next message needs. Where nothing says how large the
 * window is, there is none, and only the bound by rows holds: a small server that took a long chat until now still does.
 * `besideTokens` stands beside every conversation, the instructions, pinned files and tools: in a small window half can be
 * more than they leave.
 */
export function roomForHistory(
  windowTokens: number | undefined,
  isCached: boolean,
  besideTokens = 0,
): HistoryRoom {
  if (windowTokens === undefined) return { tokens: 0, inSteps: false, holds: 0 };
  const holds = Math.max(0, Math.floor(0.8 * windowTokens) - besideTokens);
  const most = isCached ? MOST_TOKENS.cached : MOST_TOKENS.uncached;
  return { tokens: Math.min(most, Math.floor(windowTokens / 2), holds), inSteps: isCached, holds };
}

/** About four bytes to a token. Counted by letters, a text in Chinese would be taken for a quarter of what it is. */
function tokensOf(message: Message): number {
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return estimateMessageTokens(message) + Math.ceil((Buffer.byteLength(text) - text.length) / 4);
}

/** Said once in a chat, when its first messages are no longer sent. */
export const OLDEST_STAY_BEHIND =
  "Omega no longer sees the oldest messages of this chat. /compact sums them up.";

/**
 * How many of the oldest rows stay behind: none while the conversation fits into the room, and never more than the bound by
 * rows would leave behind. Above the room a quarter of it is freed at once, so the start stays where it is for a while. The
 * bound by rows moves in steps only as long as the rows that this adds fit into the window too.
 */
export function rowsLeftBehind(history: readonly Message[], room: HistoryRoom): number {
  const newest = liveHistoryTrimStart(history);
  if (newest === 0) return 0;
  const sizes = history.map(tokensOf);
  const from = (start: number): number =>
    sizes.slice(start).reduce((sum, tokens) => sum + tokens, 0);
  const over = from(0) - room.tokens;
  if (over <= 0) return 0;
  const inSteps = liveHistoryTrimStart(history, MAX_LIVE_HISTORY_MESSAGES, true);
  const byRows = room.inSteps && from(inSteps) <= room.holds ? inSteps : newest;
  const step = Math.max(1, Math.floor(room.tokens / 4));
  let toFree = Math.ceil(over / step) * step;
  const first = history.findIndex((message, index) => {
    if (toFree <= 0 && opensTranscriptTurn(message)) return true;
    toFree -= sizes[index]!;
    return false;
  });
  return first < 0 ? byRows : Math.min(first, byRows);
}

/**
 * Build the bounded history sent to the model without mutating the transcript shared by persistence
 * and slash commands. A compacted summary is retained even when it falls before the recent window;
 * otherwise a long session could silently lose the context that auto-compaction intentionally saved.
 */
export function liveHistoryContext(
  history: readonly Message[],
  bound: number | HistoryRoom = MAX_LIVE_HISTORY_MESSAGES,
): Message[] {
  const start =
    typeof bound === "number" ? liveHistoryTrimStart(history, bound) : rowsLeftBehind(history, bound);
  if (start === 0) return [...history];
  const summary = [...history.slice(0, start)]
    .reverse()
    .find(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.trimStart().startsWith(COMPACT_SUMMARY_HEADER),
    );
  return [...(summary === undefined ? [] : [summary]), ...history.slice(start)];
}
