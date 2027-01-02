import { estimateContextTokens, isPinnedSummaryMessage } from "../context-budget.js";
import { holdsField, ownField, regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { withoutEdgeRuns } from "../path-segment.js";
import type { Message } from "../types.js";

const DEFAULT_STICKY_CACHE_KEY_PREFIX = "omega-sess-";
const MAX_PROMPT_CACHE_KEY_CHARS = 64;

/** Default refill fraction after context-overflow trimming when no surface overrides it. */
export const DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION = 0.5;

/**
 * Derive a deterministic, provider-safe sticky `prompt_cache_key` (`omega-sess-<id>`) from a
 * session or trajectory identifier so every turn of a multi-hour run hits the same KV prefix.
 */
export function deriveStickyPromptCacheKey(sessionOrTrajectoryId: string): string {
  const trimmed = sessionOrTrajectoryId.trim();
  const sanitized = withoutEdgeRuns(regExpReplace(trimmed, /[^A-Za-z0-9._:-]+/gu, "-"), "-");
  const core = sanitized.length > 0 ? sanitized : "default";
  if (core.startsWith(DEFAULT_STICKY_CACHE_KEY_PREFIX)) {
    return core.slice(0, MAX_PROMPT_CACHE_KEY_CHARS);
  }
  return `${DEFAULT_STICKY_CACHE_KEY_PREFIX}${core}`.slice(0, MAX_PROMPT_CACHE_KEY_CHARS);
}

/** Policy options controlling sticky prompt-cache keys and provider cache breakpoints. */
export interface PromptCachePolicyOptions {
  /** Target refill fraction after context-overflow trimming. Defaults to `0.5`; pass `undefined` explicitly to omit. */
  readonly contextOverflowRefillFraction?: number | undefined;
  /** Preserve the prompt-cache prefix during overflow trimming. Defaults to `true`. */
  readonly cacheSafeOverflowTrim?: boolean | undefined;
}

/** Resolved prompt-cache options attached to model requests for sticky prefix reuse. */
export interface StickyPromptCacheOptions {
  readonly promptCacheKey: string;
  readonly contextOverflowRefillFraction?: number;
  readonly cacheSafeOverflowTrim?: true;
}

/** Keep interactive and managed chat surfaces on the same sticky prompt-cache and overflow policy. */
export function chatPromptCacheOptions(
  sessionId: string,
  policy?: PromptCachePolicyOptions,
): StickyPromptCacheOptions {
  const hasPolicy = policy !== undefined;
  const refillFraction =
    hasPolicy && holdsField(policy, "contextOverflowRefillFraction")
      ? ownField(policy, "contextOverflowRefillFraction")
      : DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION;
  const cacheSafeOverflowTrim =
    hasPolicy && holdsField(policy, "cacheSafeOverflowTrim")
      ? ownField(policy, "cacheSafeOverflowTrim")
      : true;
  return {
    promptCacheKey: deriveStickyPromptCacheKey(sessionId),
    ...(refillFraction !== undefined ? { contextOverflowRefillFraction: refillFraction } : {}),
    ...(cacheSafeOverflowTrim ? { cacheSafeOverflowTrim: true } : {}),
  };
}

/** How much of what the model reads at once the shortened chat may take: the instructions, the tools and the answer need the rest. */
const FOLDED_SHARE = 0.5;
/** Without a number in the refusal: the share of the refused chat that is sent. */
const FOLDED_WITHOUT_NUMBER = 0.5;
/** The most of one message, as a share of that room: one long paste does not push out everything else. */
const ONE_MESSAGE = 0.25;
const NAMED_REQUEST_CHARS = 300;
const CHARS_PER_TOKEN = 4;

/** Notice inserted when earlier conversation history has been folded to recover context. */
export const FOLDED_CHAT_NOTICE =
  "The chat is longer than the model can read at once, so Omega sent this message again with the earlier part shortened. The saved chat is unchanged; /compact shortens it for good.";

const OVERFLOW_TEXT: readonly RegExp[] = [
  /^(?:[A-Za-z]*Error: )?Model request to \S+ is too large: /u,
  /\bcontext_length_exceeded\b/iu,
  /\bexceeds? (?:the |this )?(?:model's )?(?:maximum |available )?context (?:window|length|size|limit)\b/iu,
  /\bmaximum context length is \d/iu,
  /\blonger than the model's context length\b/iu,
  /\b(?:prompt|input) is too long\b/iu,
  /\binput token count \(\d[\d,]*\) exceeds\b/iu,
  /\btoo large for model with \d[\d,]* maximum context length\b/iu,
  /\bloaded with context length of only \d/iu,
  /\bgreater than the context length\b/iu,
  /\bn_keep\b.{0,20}\bn_ctx\b/iu,
];

/** A per-minute token limit also speaks of large requests; that is a wait, not a full chat. */
const RATE_TEXT = /\brate[ _-]?limit|\btokens per min|\btoo many requests\b/iu;

/** The number that stands beside the words for the window: a refusal also holds what was sent, dates and names of models. */
const ALLOWED: readonly RegExp[] = [
  /\bagainst an? (\d[\d,]*)-token window\b/iu,
  /\bmaximum context length is (\d[\d,]*)/iu,
  /\b(\d[\d,]*) maximum context length\b/iu,
  / > ?(\d[\d,]*)/u,
  /\btokens allowed \((\d[\d,]*)\)/iu,
  /\bn_ctx\W{0,4}(\d[\d,]*)/iu,
  /\bcontext (?:length|window|size|limit)\D{0,30}(\d[\d,]*)/iu,
];

/** How many tokens the model reads at once, when the refusal says it. */
export function tokensAllowed(refusal: string): number | undefined {
  for (const pattern of ALLOWED) {
    const tokens = Number(regExpExec(pattern, refusal)?.[1]?.replaceAll(",", ""));
    if (tokens >= 1_000 && tokens <= 20_000_000) return tokens;
  }
  return undefined;
}

/** True when a turn failed because the chat, or its last message, is longer than the model can read at once. */
export function isContextWindowFullError(message: string): boolean {
  return (
    OVERFLOW_TEXT.some((pattern) => regExpTest(pattern, message)) && !regExpTest(RATE_TEXT, message)
  );
}

/** State tracking whether a turn has already retried after folding overflowed context. */
export interface FoldedRetryTurnState {
  readonly message: string;
  /** The turn was asked with a shorter chat already. */
  readonly folded: boolean;
  /** A tool has run, or a part of the answer is out: asked again, the turn would do or say it twice. */
  readonly begun: boolean;
  readonly stopped: boolean;
}

/** Whether a turn that failed with `message` is asked once more with a shorter chat. */
export function mayFoldAndAskAgain(turn: FoldedRetryTurnState): boolean {
  const folded = ownField(turn, "folded") === true;
  const begun = ownField(turn, "begun") === true;
  const stopped = ownField(turn, "stopped") === true;
  const message = ownField(turn, "message");
  return (
    !folded &&
    !begun &&
    !stopped &&
    typeof message === "string" &&
    isContextWindowFullError(message)
  );
}

/**
 * `history` for that second request: its newest turns, whole as far as they fit, behind a note that names what the person asked
 * for before. No model writes the note: a request for a summary would be too long as well. Undefined when nothing gets shorter.
 */
export function foldedHistory(history: readonly Message[], refusal: string): Message[] | undefined {
  const before = estimateContextTokens(history);
  const window = tokensAllowed(refusal);
  const room = Math.floor(
    Math.min(
      before * FOLDED_WITHOUT_NUMBER,
      window === undefined ? Number.POSITIVE_INFINITY : window * FOLDED_SHARE,
    ),
  );
  const mostChars = Math.max(NAMED_REQUEST_CHARS, Math.floor(room * ONE_MESSAGE) * CHARS_PER_TOKEN);
  const standing = history.filter(isStanding).map((message) => shortened(message, mostChars));
  const turns = turnsOf(history.filter((message) => !isStanding(message)));
  const noteRoom = Math.floor(room / 8);
  let left = room - noteRoom - estimateContextTokens(standing);
  const kept: Message[][] = [];
  for (let turn = turns.pop(); turn !== undefined; turn = turns.pop()) {
    const short = turn.map((message) => shortened(message, mostChars));
    const size = estimateContextTokens(short);
    if (size > left) {
      turns.push(turn);
      break;
    }
    left -= size;
    kept.unshift(short);
  }
  const note = turns.length === 0 ? [] : [earlierPart(turns, noteRoom * CHARS_PER_TOKEN)];
  const folded = [...standing, ...note, ...kept.flat()];
  return estimateContextTokens(folded) < before * 0.75 ? folded : undefined;
}

/** The instructions a chat holds, and the summary of an earlier `/compact`. */
const isStanding = (message: Message): boolean =>
  message.role === "system" || message.role === "developer" || isPinnedSummaryMessage(message);

/** A turn begins with what the person wrote, so a tool's result stays with its call. */
function turnsOf(messages: readonly Message[]): Message[][] {
  const turns: Message[][] = [];
  for (const message of messages) {
    const last = turns.at(-1);
    if (last === undefined || message.role === "user") turns.push([message]);
    else last.push(message);
  }
  return turns;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const end =
    characters.segment(value.slice(0, maxChars + 1)).containing(maxChars)?.index ?? maxChars;
  return `${value.slice(0, end)}…`;
}

function oneLine(value: string): string {
  return regExpReplace(value, /\s+/gu, " ").trim();
}

function messageContentToText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function shortened(message: Message, mostChars: number): Message {
  const cut = (text: string): string =>
    text.length <= mostChars
      ? text
      : `${truncateText(text, mostChars)}\n[The rest of this message was left out: the chat is longer than the model can read at once.]`;
  if (typeof message.content === "string") {
    const content = cut(message.content);
    return content === message.content ? message : { ...message, content };
  }
  const content = message.content.map((part) => {
    if (part.type !== "text") return part;
    const text = cut(part.text);
    return text === part.text ? part : { ...part, text };
  });
  return content.every((part, index) => part === message.content[index])
    ? message
    : { ...message, content };
}

/** The newest requests of the part that is left out, as many as fit into `room` characters, in the order they were made. */
function earlierPart(turns: readonly (readonly Message[])[], room: number): Message {
  const requests: string[] = [];
  let left = room;
  for (const [first] of [...turns].reverse()) {
    const asked =
      first?.role === "user"
        ? truncateText(oneLine(messageContentToText(first.content)), NAMED_REQUEST_CHARS)
        : "";
    if (asked === "") continue;
    if (asked.length + 3 > left) break;
    left -= asked.length + 3;
    requests.unshift(`- ${asked}`);
  }
  const head = `[The earlier part of this chat (${turns.length} ${turns.length === 1 ? "turn" : "turns"}) is left out, because the model cannot read all of it at once.`;
  return {
    role: "user",
    content:
      requests.length === 0
        ? `${head}]`
        : `${head} There the user asked, oldest first:\n${requests.join("\n")}]`,
  };
}
