/**
 * A turn the model could not take because the chat is longer than its context window: Omega's own refusal
 * (`ModelRequestTooLargeError` in core, which has cut the run's own work first) or the provider's words for it.
 * The chat screens say so in fixed text; the provider's text is never repeated.
 */

/** What helps in a chat that is still open. A shorter message does not: the refused one stays in the chat and is sent again. */
export const CONTEXT_WINDOW_FULL_FIX =
  "Type /compact to shorten a long chat, /rewind to take back a message that is too long, or /new to start a fresh chat.";

/** Why a typed `/compact` folded nothing when even the summary request was too long. */
export const COMPACT_CHAT_TOO_LONG =
  "the chat is too long for the model to summarize in one request — /new starts a fresh chat";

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

import { regExpExec, regExpTest } from "../own-fields.js";
