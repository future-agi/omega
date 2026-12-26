/**
 * What a saved chat is called by: the first message and the last one, for the resume picker and the row "Last chat", derived in one
 * place so the session index and the full record scan give the same words.
 */
import { answerInWords, isGoOn, isGreeting, saysNo, saysStop } from "./answer-words.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./terminal-text-sanitizer.js";
import type { Message } from "@omega/core";
import { opensTranscriptTurn, syntheticTurnTag } from "./transcript-turns.js";
import { TURN_LOST } from "./turn-work-done.js";

/** The longest first user message a session summary carries (the picker shows about 60 of it). */
export const CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH = 120;

/** "go on", "yes", "stop", "hello": it says nothing about what a chat is about. "go on with the quiz" does. */
export const namesNothing = (message: string): boolean =>
  isGoOn(message) ||
  isGreeting(message) ||
  answerInWords(message) !== undefined ||
  saysNo(message) ||
  saysStop(message);

/**
 * The first question asked in a persisted transcript, as one display line: a `/compact` summary or a
 * steering row is not one; escape sequences and control characters are removed (the text is shown in
 * the terminal), whitespace runs collapsed, and the line bounded. "go on" only when nothing else was asked.
 */
export function chatSessionFirstMessage(transcript: unknown): string | undefined {
  return pick(Array.isArray(transcript) ? transcript : []);
}

/** The last question asked, in the same form: what the chat was about when it was left. */
export function chatSessionLastMessage(transcript: unknown): string | undefined {
  return pick(Array.isArray(transcript) ? [...transcript].reverse() : []);
}

/**
 * Whether the last message has no answer because Omega was closed in the middle of it. One that the person stopped is none of these: they
 * know it.
 */
export function chatSessionWasCutOff(transcript: unknown): boolean {
  const rows: readonly unknown[] = Array.isArray(transcript) ? transcript : [];
  let at = rows.length - 1;
  while (at >= 0 && askedLine(rows[at]) === undefined) at -= 1;
  if (at < 0 || syntheticTurnTag(rows[at] as Message) !== undefined) return false;
  const answers = rows.slice(at + 1).flatMap((row: unknown) => {
    const { role, content } = (row ?? {}) as {
      readonly role?: unknown;
      readonly content?: unknown;
    };
    return role === "assistant" && typeof content === "string" ? [content] : [];
  });
  const last = answers.at(-1);
  return last === undefined || last.includes(TURN_LOST);
}

function pick(rows: readonly unknown[]): string | undefined {
  let other: string | undefined;
  for (const entry of rows) {
    const line = askedLine(entry);
    if (line === undefined || line === "") continue;
    if (!namesNothing(line)) return line;
    other ??= line;
  }
  return other;
}

/** What Omega writes in the place of a picture or a file (image-input.ts). It is for the model, not a word of the person. */
const MARK_OF_A_FILE =
  /\[\d+ (?:image )?attachments? (?:supplied for this turn; [^\]]*|of this message (?:was|were) not sent to the model)\]/gu;

/** The words of a message in one line, "" for one that is only a picture; undefined for a row that no person wrote. */
function askedLine(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const row = entry as Record<string, unknown>;
  const content = row["content"];
  if (
    row["role"] !== "user" ||
    typeof content !== "string" ||
    !opensTranscriptTurn({ role: "user", content })
  )
    return undefined;
  const line = replaceControlCharsWithSpaces(sanitizeExternalTerminalText(content))
    .replace(MARK_OF_A_FILE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(line).slice(0, CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH).join("");
}
