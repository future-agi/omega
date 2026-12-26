import { Box, Text } from "ink";
import { useRef, useState } from "react";
import type { KeyAnswer, KeyQuestionText } from "../../key-question.js";
import type { WithTheme } from "../types.js";
import { markOf } from "./choice-hint.js";
import { useQuestionKeys } from "./use-question-keys.js";
import { usePaintAtOnce } from "./use-shown-ms.js";

export interface KeyQuestionProps extends WithTheme {
  readonly asked: KeyQuestionText;
  readonly onAnswer: (answer: KeyAnswer) => void;
  /** Typed text is no answer. It stands in the message box, apart from the message that is asked about. */
  readonly onStrayInput: (text: string) => void;
  readonly onStrayErase: () => void;
}

/** Before a key in a message goes to the model: the question, and its answers under it. Up, Down, Enter and Esc. */
export function KeyQuestion({
  theme,
  asked,
  onAnswer,
  onStrayInput,
  onStrayErase,
}: KeyQuestionProps) {
  const [marked, setMarked] = useState(asked.marked);
  const markedRef = useRef(asked.marked);
  const answer = (what: KeyAnswer): true => {
    clock.answered();
    onAnswer(what);
    return true;
  };
  const { keys, clock } = useQuestionKeys({
    prompt: asked.question,
    isKey: () => false,
    draft: () => "",
    onStrayInput,
    onStrayErase,
    onInput: (input) => {
      switch (input.kind) {
        case "enter":
          return answer(asked.choices[markedRef.current]!.answer);
        case "esc":
          return answer("back");
        case "line":
          if (keys.line.length > 0) onStrayInput(keys.line);
          keys.line = "";
          return false;
        case "message":
        case "words":
          keys.line = "";
          onStrayInput(input.text);
          return false;
        case "move":
          markedRef.current = Math.min(
            Math.max(0, markedRef.current + input.delta),
            asked.choices.length - 1,
          );
          setMarked(markedRef.current);
          return false;
        default:
          return false;
      }
    },
  });
  usePaintAtOnce(String(marked));
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text color={theme.text}>{asked.question}</Text>
      <Box flexDirection="column" marginTop={1}>
        {asked.choices.map(({ answer: what, words }, index) => (
          <Text key={what} color={index === marked ? theme.accentBright : theme.text}>
            {`${markOf(index === marked)}${words}`}
          </Text>
        ))}
      </Box>
    </Box>
  );
}
