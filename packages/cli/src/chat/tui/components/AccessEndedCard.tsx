import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import type { AccessChoice } from "../../ended-access.js";
import {
  CONSENT_DISARM_NOTICE,
  CONSENT_TYPING_REFUSAL,
  consentEnterWait,
  consentGesture,
  consentShortcutsArmed,
} from "../consent-gesture.js";
import { useLiveState } from "../live-state.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { asAnswerKey } from "../terminal-input-guard.js";
import type { WithTheme } from "../types.js";
import { usePromptClock } from "./use-shown-ms.js";

export interface AccessEndedCardProps extends WithTheme {
  /** The last one is "Not now". */
  readonly choices: readonly AccessChoice[];
  /** Whether a message waits for the choice. */
  readonly waits: boolean;
  readonly onChoose: (choice: AccessChoice) => void;
  /** What the person was typing when the card came: it belongs to the message box. */
  readonly onStrayInput: (text: string) => void;
}

/**
 * The ways on after a sign-in, a key or a plan ended. It comes while the person may be typing, or stands there before the
 * first message, and one of the ways changes who pays: so it opens on "Not now", takes no answer in its first moment, and
 * typed text never chooses (consent-gesture.ts). A number only moves the mark, because a message can begin with one.
 */
export function AccessEndedCard({
  theme,
  choices,
  waits,
  onChoose,
  onStrayInput,
}: AccessEndedCardProps) {
  const [at, setAt, readAt] = useLiveState(choices.length - 1);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const typed = useRef({ now: false, ever: false });
  const numbers = useRef(""); // that moved the mark: they are the start of a message when text follows
  const answered = useRef(false);
  const clock = usePromptClock(choices.map(({ label }) => label).join("\n"));
  useInput((input, inkKey) => {
    if (answered.current) return;
    const key = asAnswerKey(inkKey, input);
    const leaves = key.escape === true || (key.ctrl && input === "c");
    if (key.ctrl && !leaves) return;
    const armed = consentShortcutsArmed({
      shownMs: clock.shownMs(),
      strayText: typed.current.ever,
      arrivalBarrier: false,
      keyHeld: clock.keyHeld(),
    });
    if (armed && key.meta !== true && /^[1-9]$/u.test(input) && Number(input) <= choices.length) {
      numbers.current += input;
      setAt(Number(input) - 1);
      setNotice(undefined);
      return;
    }
    const gesture = leaves
      ? ({ kind: "cancel" } as const)
      : consentGesture(input, key, readAt(), choices, typed.current.now);
    if (gesture.kind === "commit" || gesture.kind === "cancel") {
      const early = consentEnterWait({ shownMs: clock.shownMs(), keyHeld: clock.keyHeld() });
      const choice = gesture.kind === "commit" ? gesture.option : choices.at(-1);
      if (early !== undefined || choice === undefined) return;
      answered.current = true;
      onChoose(choice);
    } else if (gesture.kind === "move") {
      numbers.current = "";
      setAt((row) => row + gesture.delta);
      setNotice(undefined);
    } else if (gesture.kind === "disarm") {
      typed.current.now = false;
      setNotice(CONSENT_DISARM_NOTICE);
    } else if (gesture.kind === "refuse") {
      setNotice(CONSENT_TYPING_REFUSAL);
    } else if (gesture.kind === "text") {
      typed.current = { now: true, ever: true };
      const text = sanitizeStrayPromptText(numbers.current + gesture.text);
      if (numbers.current !== "") setAt(choices.length - 1);
      numbers.current = "";
      if (text !== undefined) onStrayInput(text);
    }
  });
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text color={theme.text} bold>
        {waits
          ? "How do you want to go on? Your message is sent then."
          : "How do you want to go on?"}
      </Text>
      {choices.map(({ label }, index) => (
        <Text
          key={label}
          color={index === at ? theme.accentBright : theme.text}
          bold={index === at}
        >
          {`${index === at ? "❯" : " "} ${index + 1}  ${label}`}
        </Text>
      ))}
      <Text color={theme.dim}>{notice ?? "↑/↓ or a number, then ⏎ · esc not now"}</Text>
    </Box>
  );
}
