import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { cellWidth, headOf } from "../../cell-width.js";
import { CHOICE_HINT, ChoiceHint, markOf } from "./choice-hint.js";
import { usePaintAtOnce } from "./use-shown-ms.js";

export interface BottomChoice {
  readonly id: string;
  readonly text: string;
  readonly onChoose: () => void;
}

export interface BottomListProps extends WithTheme {
  readonly title: string;
  /** What is so, above the choices, and not to choose. */
  readonly facts?: readonly string[];
  readonly choices: readonly BottomChoice[];
  readonly columns: number;
  readonly rows: number;
  readonly onBack: () => void;
  /** Text goes to the message: the person wrote on. */
  readonly onText: (text: string) => void;
}

/** Rows of a list that the rest of the screen leaves it at least. */
const LEAST_ROWS = 3;
/** The title, the empty row, the hint, the two rows at the bottom, and one row of the chat. */
const OTHER_ROWS = 7;

/** A list behind the rows at the bottom: Up and Down move, Enter takes the marked line, Esc goes back. */
export function BottomList({
  theme,
  title,
  facts = [],
  choices,
  columns,
  rows,
  onBack,
  onText,
}: BottomListProps) {
  // The mark stays with its line when the list changes under it: something may end while a person looks.
  const [marked, setMarked] = useState(choices[0]?.id);
  const [lastAt, setLastAt] = useState(0);
  const found = choices.findIndex(({ id }) => id === marked);
  const at = found >= 0 ? found : Math.min(lastAt, Math.max(0, choices.length - 1));
  const live = useRef({ at, choices });
  live.current = { at, choices };
  const move = (by: number): void => {
    const next = Math.min(live.current.choices.length - 1, Math.max(0, live.current.at + by));
    live.current = { ...live.current, at: next };
    setMarked(live.current.choices[next]?.id);
    setLastAt(next);
  };
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) onBack();
    else if (key.upArrow || key.leftArrow) {
      // Above the first line stands the message.
      if (live.current.at === 0) onBack();
      else move(-1);
    } else if (key.downArrow || key.rightArrow || key.tab) move(1);
    else if (key.return) live.current.choices[live.current.at]?.onChoose();
    else if (!key.ctrl && !key.meta && input.length > 0 && !key.backspace && !key.delete)
      onText(input);
  });
  usePaintAtOnce(`${title}\n${at}\n${choices.map(({ text }) => text).join("\n")}`);
  const room = Math.max(LEAST_ROWS, rows - OTHER_ROWS - facts.length);
  const from = Math.min(Math.max(0, at - room + 1), Math.max(0, choices.length - room));
  const width = Math.max(8, columns - 4);
  const fit = (text: string): string =>
    cellWidth(text) <= width ? text : `${headOf(text, width - 1)}…`;
  return (
    <Box flexDirection="column" paddingLeft={2}>
      <Text bold>{fit(title)}</Text>
      {facts.map((fact) => (
        <Text key={fact} color={theme.muted}>
          {fit(fact)}
        </Text>
      ))}
      {choices.slice(from, from + room).map(({ id, text }, index) => {
        const isMarked = from + index === at;
        return (
          <Text
            key={id}
            {...(isMarked ? { color: theme.accent, bold: true } : { color: theme.text })}
          >
            {`${markOf(isMarked)}${fit(text)}`}
          </Text>
        );
      })}
      <Text> </Text>
      <ChoiceHint theme={theme} text={CHOICE_HINT} />
    </Box>
  );
}
