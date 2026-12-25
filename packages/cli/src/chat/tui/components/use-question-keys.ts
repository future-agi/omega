import { useInput } from "ink";
import { useEffect, useRef } from "react";
import { QUESTION_NEW_MS, type QuestionInput, QuestionKeys } from "../consent-gesture.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { asAnswerKey, lastAnsweringKey } from "../terminal-input-guard.js";
import { type PromptClock, usePromptClock } from "./use-shown-ms.js";

export interface QuestionKeysOptions {
  /** What is asked. Another question starts its time again. */
  readonly prompt: string;
  readonly isKey: (key: string) => boolean;
  /** What stands in the message line. */
  readonly draft: () => string;
  /** Text that was no answer goes to the message line. */
  readonly onStrayInput: (text: string) => void;
  /** Backspace in the message line. */
  readonly onStrayErase?: (() => void) | undefined;
  /** Returns true when this answered the question. `withEnter`: Enter came right behind the key ("1" and Enter). */
  readonly onInput: (input: QuestionInput, withEnter: boolean) => boolean;
}

/** The keys of a small question of Omega, by the rules of consent-gesture.ts. Ctrl-C is Esc. */
export function useQuestionKeys(options: QuestionKeysOptions): {
  readonly keys: QuestionKeys;
  readonly clock: PromptClock;
} {
  const clock = usePromptClock(options.prompt);
  const latest = useRef(options);
  latest.current = options;
  const withEnter = useRef(false);
  const answered = useRef(false);
  const held = useRef<QuestionKeys>(undefined);
  held.current ??= new QuestionKeys({
    shownMs: clock.shownMs,
    newForMs: () => QUESTION_NEW_MS,
    typing: clock.typing,
    typedOn: clock.typedOn,
    begun: () => latest.current.draft().trim().length > 0,
    sinceSameKey: clock.sinceSameKey,
    answeredLast: lastAnsweringKey,
    isKey: (key) => latest.current.isKey(key),
    on: (input) => {
      if (answered.current) return true;
      if (input.kind === "erase") {
        latest.current.onStrayErase?.();
        return false;
      }
      if (input.kind !== "message") clock.tookKey();
      answered.current = latest.current.onInput(input, withEnter.current);
      if (answered.current) giveRest.current();
      return answered.current;
    },
  });
  const keys = held.current;
  /** What still stands on the question is not lost, however it ends. */
  const giveRest = useRef(() => {
    const rest = keys.line; // a key that waited to be alone is no text
    keys.clear();
    if (rest.trim().length > 0) latest.current.onStrayInput(rest);
  });
  useEffect(() => () => giveRest.current(), []);
  useInput((input, inkKey) => {
    const key = asAnswerKey(inkKey, input);
    if (answered.current) {
      // The question is still on the screen for a moment: the message goes on.
      const text =
        key.ctrl === true || key.escape === true || key.return === true
          ? undefined
          : sanitizeStrayPromptText(input);
      if (text !== undefined) latest.current.onStrayInput(text);
      return;
    }
    if (key.ctrl === true && input === "c") {
      clock.tookKey();
      answered.current = latest.current.onInput({ kind: "esc" }, false);
      if (answered.current) giveRest.current();
      return;
    }
    withEnter.current = key.return === true || /[\r\n]$/u.test(input);
    keys.press(input, key);
    withEnter.current = false;
  });
  return { keys, clock };
}
