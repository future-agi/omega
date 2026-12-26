import { Box, Text } from "ink";
import { useState } from "react";
import { answerInWords, mayBecomeAnswer } from "../../answer-words.js";
import type { UndoPlan } from "../../undo-plan.js";
import type { WithTheme } from "../types.js";
import { keyArrivedNotice, keyNotUsedNotice } from "./approval-keys.js";
import { useQuestionKeys } from "./use-question-keys.js";
import { usePaintAtOnce } from "./use-shown-ms.js";

/** `anyway`: also the files that changed since. `message`: no answer, the person began a message. */
export type UndoAnswer = "take" | "anyway" | "leave" | "message";

export interface UndoQuestionProps extends WithTheme {
  readonly plan: UndoPlan;
  readonly onAnswer: (answer: UndoAnswer) => void;
  /** Anything but an answer is the start of a message: nothing is taken back, and the message box gets it. */
  readonly onStrayInput: (text: string) => void;
  /** What stands in the message box. */
  readonly draft: () => string;
}

/**
 * The question before /undo: one line, and under it only what stays as it is. Its keys follow the rules of every question
 * (consent-gesture.ts). Only a message that begins here closes it at once: nothing is lost by that, and the box has the text.
 */
export function UndoQuestion({ theme, plan, onAnswer, onStrayInput, draft }: UndoQuestionProps) {
  const [line, setLine] = useState("");
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const say = (text: string | undefined): false => {
    setNotice(text);
    return false;
  };
  const answer = (what: UndoAnswer): true => {
    clock.answered();
    onAnswer(what);
    return true;
  };
  /** Its keys were no answer to a question, so an Enter behind them sends the message. */
  const goOnAsMessage = (): true => {
    onAnswer("message");
    return true;
  };
  const keysInWords = [
    ...(plan.takes ? ["Enter yes"] : []),
    ...(plan.anyway === undefined ? [] : [`2 ${plan.anyway}`]),
    "Esc no",
  ].join(" · ");
  const { keys, clock } = useQuestionKeys({
    prompt: plan.question,
    isKey: (key) => /^\d$/u.test(key),
    draft,
    onStrayInput,
    onInput: (input) => {
      switch (input.kind) {
        case "line":
          if (!mayBecomeAnswer(keys.line)) return goOnAsMessage();
          setLine(keys.line);
          return say(
            keys.pressed() === "1" && plan.takes
              ? keyArrivedNotice("1", "yes")
              : keys.pressed() === "2" && plan.anyway !== undefined
                ? keyArrivedNotice("2", plan.anyway)
                : undefined,
          );
        case "message":
          onStrayInput(input.text);
          return goOnAsMessage(); // else the Enter that sends the message would take the files back
        case "key":
          if (input.key === "1" && plan.takes) return answer("take");
          return input.key === "2" && plan.anyway !== undefined
            ? answer("anyway")
            : say(`there is no ${input.key} here`);
        case "words": {
          const said = draft().trim().length > 0 ? undefined : answerInWords(input.text);
          keys.line = said === undefined ? input.text : ""; // what is no answer goes to the message box with the rest
          if (said === undefined) return goOnAsMessage();
          return answer(said === "no" ? "leave" : plan.takes ? "take" : "anyway");
        }
        case "enter":
          return plan.takes ? answer("take") : say("Enter is no answer here");
        case "move":
          return say("the arrows choose nothing here");
        case "esc":
          return answer("leave");
        case "unused":
          return say(keyNotUsedNotice(input.key, input.why, keysInWords));
        default:
          return false;
      }
    },
  });
  usePaintAtOnce(JSON.stringify([line, notice]));
  const notes = [
    ...plan.notes,
    ...(line.trim().length > 0
      ? [`${line.trim()}  Enter: ${answerInWords(line) ?? "no answer"}`]
      : []),
    ...(notice === undefined ? [] : [notice]),
  ];
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text color={theme.text}>
        {plan.question} <Text color={theme.accentBright}>{keysInWords}</Text>
      </Text>
      {notes.map((note) => (
        <Text key={note} color={theme.muted}>
          {note}
        </Text>
      ))}
    </Box>
  );
}
