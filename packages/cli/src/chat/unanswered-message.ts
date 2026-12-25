import type { Message } from "@omega/core";
import { contentToText } from "./utils.js";
import { isSteerIntoRunningTurn } from "./steer-delivery.js";
import { opensTranscriptTurn } from "./transcript-turns.js";

/**
 * What a model reads behind a message of the person that has no answer. Why there is none is not known here (stopped, failed,
 * the chat closed), so the next message decides. It names no time, so earlier messages stay in the provider's cache.
 */
export const UNANSWERED_MESSAGE_NOTE =
  "[This message has no answer. The next message says what to do now: go on with this one only if the next one asks for that.]";

/**
 * The conversation as a model reads it: a message of the person without an answer says so. Some routes send two messages in
 * a row as one, and a stopped request then reads as a part of the next. The last message of `history` counts as well: the
 * request adds the new one behind it. This is found from the rows themselves, because a saved chat keeps no system rows; the
 * screen and the saved text stay as they are.
 */
export function withUnansweredNotes(history: readonly Message[]): Message[] {
  const messages = [...history];
  let waiting: number[] = [];
  const note = (): void => {
    for (const index of waiting) messages[index] = noted(messages[index]!);
    waiting = [];
  };
  history.forEach((message, index) => {
    if (message.role === "assistant") {
      // Stopped after a line break: a row without text, which a saved chat drops.
      if (contentToText(message.content).trim().length > 0) waiting = [];
    } else if (isSteer(message)) {
      if (waiting.length > 0) waiting.push(index);
    } else if (opensTranscriptTurn(message)) {
      note();
      waiting = [index];
    }
  });
  note();
  return messages;
}

/** Sent into a running turn: it belongs to the question of that turn. */
const isSteer = (message: Message): boolean =>
  message.role === "user" &&
  typeof message.content === "string" &&
  isSteerIntoRunningTurn(message.content);

function noted(message: Message): Message {
  return {
    ...message,
    content:
      typeof message.content === "string"
        ? `${message.content}\n\n${UNANSWERED_MESSAGE_NOTE}`
        : [...message.content, { type: "text", text: UNANSWERED_MESSAGE_NOTE }],
  };
}
