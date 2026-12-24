import { useRef } from "react";
import { redactSecretValuesInText, secretValueShape } from "@omega/core";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { createReadingClock } from "./reading-clock.js";

/** Shown when a message is held back; the draft stays in the composer. */
export const OUTGOING_KEY_HELD_LINE =
  "Not sent: this message has what looks like an API key or another credential in it. Take it out, or press Enter again to send the message as it is.";

export interface OutgoingKeyCheck {
  /**
   * Whether to hold `text` (the whole message, pastes expanded) instead of sending it. True the first time a text with
   * a known key shape is sent; the same text sent again is the user's yes, and any other text starts over.
   */
  holds(text: string): boolean;
  /**
   * The same question, put by a check that holds this Enter anyway: true when the person has to be asked about `text`
   * now. The next Enter then sends it, so nobody is asked twice about one message.
   */
  asks(text: string): boolean;
  /**
   * Whether an Enter on `text` is too early to be the answer: the question about it, or the last such Enter, came less
   * than {@link CONSENT_SHORTCUT_ARM_MS} ago. So a key that is held down never answers.
   */
  waits(text: string): boolean;
}

export function createOutgoingKeyCheck(): OutgoingKeyCheck {
  const sinceEnter = createReadingClock(CONSENT_SHORTCUT_ARM_MS);
  let asked: string | undefined;
  return {
    holds: (text) => {
      const message = text.trim();
      const ask = asked !== message && secretValueShape(message) !== undefined;
      asked = ask ? message : undefined;
      if (ask) sinceEnter.restart();
      return ask;
    },
    asks: (text) => {
      const message = text.trim();
      if (asked === message) return false;
      asked = secretValueShape(message) === undefined ? undefined : message;
      if (asked !== undefined) sinceEnter.restart();
      return asked !== undefined;
    },
    waits: (text) => {
      if (asked !== text.trim() || !sinceEnter.counting()) return false;
      sinceEnter.restart();
      return true;
    },
  };
}

export function useOutgoingKeyCheck(): OutgoingKeyCheck {
  const ref = useRef<OutgoingKeyCheck | undefined>(undefined);
  ref.current ??= createOutgoingKeyCheck();
  return ref.current;
}

/** Whether a composer line reaches the model: every line but a slash command and a `!` shell command. */
export function lineReachesModel(line: string, asMessage: boolean): boolean {
  return asMessage || !/^[/!]/u.test(line);
}

/** `text` for the user's own row and the queue preview: a key sent on purpose reads `[redacted]`, as it does on resume. */
export function maskOutgoingKeys(text: string): string {
  return redactSecretValuesInText(text);
}
