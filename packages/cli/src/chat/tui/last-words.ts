import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { withoutMark } from "./page.js";
import type { TuiMessage } from "./types.js";

/** Rows of the question that are said again. */
const QUESTION_ROWS = 3;

/**
 * What a full-screen chat leaves in the shell: the last question, and the last answer as it stood in the chat. Not the
 * whole chat: it would push away what the shell had on its screen, and `omega chat --continue` brings it back.
 * `drawn` gives the rows of a message that is laid out now (without an id: of the answer that is being written).
 */
export function lastWords(
  messages: readonly TuiMessage[],
  running: string,
  drawn: (id?: string) => string | undefined,
): string {
  const asked = messages.map((message) => message.role).lastIndexOf("user");
  if (asked < 0) return "";
  const rows = sanitizeExternalTerminalText(messages[asked]!.text).trim().split("\n");
  const question = `\u276F ${rows.slice(0, QUESTION_ROWS).join("\n  ")}${rows.length > QUESTION_ROWS ? " \u2026" : ""}\n\n`;
  const isWritten = running.trim().length > 0;
  const answer = messages
    .slice(asked + 1)
    .filter((message) => message.role === "assistant" && message.text.trim().length > 0)
    .at(-1);
  const text = isWritten ? running : answer?.text;
  if (text === undefined) return question;
  const seen = drawn(isWritten ? undefined : answer!.id)?.replace(/^(?:\s*\n)+|\s+$/gu, "") ?? "";
  // Somebody who has scrolled far up leaves an answer that is not laid out: its own text then.
  return `${question}${seen.length > 0 ? seen : withoutMark(sanitizeExternalTerminalText(text)).trim()}\n\n`;
}
