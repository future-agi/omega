import {
  deriveStickyPromptCacheKey,
  estimateContextTokens,
  isPinnedSummaryMessage,
  type Message,
} from "@omega/core";
import { isContextWindowFullError, tokensAllowed } from "./context-window-full.js";
import { CHAT_ALPHA_PARITY_COST_OPTIONS } from "./omega-runtime.js";
import { contentToText, oneLine, truncateText } from "./utils.js";

/** Keep interactive chat surfaces on the same sticky prompt-cache and overflow policy. */
export function chatPromptCacheOptions(sessionId: string) {
  const refillFraction = CHAT_ALPHA_PARITY_COST_OPTIONS.contextOverflowRefillFraction;
  return {
    promptCacheKey: deriveStickyPromptCacheKey(sessionId),
    ...(refillFraction !== undefined ? { contextOverflowRefillFraction: refillFraction } : {}),
    ...(CHAT_ALPHA_PARITY_COST_OPTIONS.cacheSafeOverflowTrim
      ? { cacheSafeOverflowTrim: true }
      : {}),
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

export const FOLDED_CHAT_NOTICE =
  "The chat is longer than the model can read at once, so Omega sent this message again with the earlier part shortened. The saved chat is unchanged; /compact shortens it for good.";

/** Whether a turn that failed with `message` is asked once more with a shorter chat. */
export function mayFoldAndAskAgain(turn: {
  readonly message: string;
  /** The turn was asked with a shorter chat already. */
  readonly folded: boolean;
  /** A tool has run, or a part of the answer is out: asked again, the turn would do or say it twice. */
  readonly begun: boolean;
  readonly stopped: boolean;
}): boolean {
  return !turn.folded && !turn.begun && !turn.stopped && isContextWindowFullError(turn.message);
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
      window === undefined ? Infinity : window * FOLDED_SHARE,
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
        ? truncateText(oneLine(contentToText(first.content)), NAMED_REQUEST_CHARS)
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
