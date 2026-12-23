/**
 * A turn the model could not take because the chat is longer than its context window: Omega's own refusal
 * (`ModelRequestTooLargeError` in core, which has cut the run's own work first) or the provider's words for it.
 * The chat screens say so in fixed text; the provider's text is never repeated.
 */

/** The one thing the person can do about it, for a chat that is still open. */
export const CONTEXT_WINDOW_FULL_FIX =
  "Type /compact to shorten the chat, send a shorter message, or type /new to start a fresh chat.";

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
];

/** A per-minute token limit also speaks of large requests; that is a wait, not a full chat. */
const RATE_TEXT = /\brate[ _-]?limit|\btokens per min|\btoo many requests\b/iu;

/** True when a turn failed because the chat, or its last message, is longer than the model can read at once. */
export function isContextWindowFullError(message: string): boolean {
  return (
    OVERFLOW_TEXT.some((pattern) => regExpTest(pattern, message)) && !regExpTest(RATE_TEXT, message)
  );
}

import { regExpTest } from "../own-fields.js";
