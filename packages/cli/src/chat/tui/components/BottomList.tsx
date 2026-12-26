import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import type { DiffRow } from "../diff-rows.js";
import type { WithTheme } from "../types.js";
import { cellWidth, headOf } from "../../cell-width.js";
import { createPasteDecoder, PASTE_FLUSH_MS, type TerminalInputEvent } from "../terminal-input.js";
import { CHOICE_HINT, ChoiceHint, markOf } from "./choice-hint.js";
import { DiffLines } from "./DiffView.js";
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
  /** Changed lines of a file, below the facts. */
  readonly lines?: readonly DiffRow[];
  readonly choices: readonly BottomChoice[];
  /** The line that is marked at first, when a person comes back to it. Without it the first one. */
  readonly startAt?: string;
  readonly columns: number;
  readonly rows: number;
  readonly onBack: () => void;
  /** What is typed or pasted goes to the message: the person wrote on. */
  readonly paste: ListPaste;
}

/** Rows of a list that the rest of the screen leaves it at least. */
const LEAST_ROWS = 3;
/** The title, the empty row, the hint, the two rows at the bottom, and one row of the chat. */
export const OTHER_ROWS = 8;

/** How long a paste may pause before what is there goes to the message: as long as the box waits for the rest of one (ms). */
const PASTE_PAUSE_MS = PASTE_FLUSH_MS + 1_000;

export interface ListPaste {
  readonly isOpen: () => boolean;
  readonly push: (input: string) => void;
}

/**
 * Text for the message while a list is open. A terminal cuts a paste into pieces with marks around them, and nothing in it is
 * a key: a line end in it must not take the marked line, nor send anything. It is held above the pages of the list, because a
 * page can go away in the middle of a paste (its job ends).
 */
export function useListPaste(
  onText: (text: string) => void,
  onPaste: (text: string) => void,
): ListPaste {
  const latest = useRef({ onText, onPaste });
  latest.current = { onText, onPaste };
  const [paste] = useState(() => {
    const decoder = createPasteDecoder();
    let pause: ReturnType<typeof setTimeout> | undefined;
    const give = (events: readonly TerminalInputEvent[]): void => {
      for (const event of events) {
        if (event.kind === "paste") latest.current.onPaste(event.text);
        else if (event.kind === "text") latest.current.onText(event.text);
      }
    };
    return {
      isOpen: () => decoder.isPasting(),
      push: (input: string): void => {
        clearTimeout(pause);
        const events = decoder.push(input);
        if (events[0]?.kind === "raw") latest.current.onText(input);
        else give(events);
        // The end of a paste that never comes: what is there goes to the message.
        if (decoder.isPasting()) pause = setTimeout(() => give(decoder.flush()), PASTE_PAUSE_MS);
      },
      stop: () => clearTimeout(pause),
    };
  });
  useEffect(() => paste.stop, [paste]);
  return paste;
}

/** A list behind the rows at the bottom: Up and Down move, Enter takes the marked line, Esc goes back. */
export function BottomList({
  theme,
  title,
  facts = [],
  lines = [],
  choices,
  startAt,
  columns,
  rows,
  onBack,
  paste,
}: BottomListProps) {
  // The mark stays with its line when the list changes under it: something may end while a person looks.
  const [marked, setMarked] = useState(startAt ?? choices[0]?.id);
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
    if (key.eventType === "release") return;
    const isPasting = paste.isOpen();
    if (!isPasting && (key.escape || (key.ctrl && input === "c"))) onBack();
    else if (!isPasting && (key.upArrow || key.leftArrow)) {
      // Above the first line stands the message.
      if (live.current.at === 0) onBack();
      else move(-1);
    } else if (!isPasting && (key.downArrow || key.rightArrow || key.tab)) move(1);
    else if (!isPasting && key.return) live.current.choices[live.current.at]?.onChoose();
    else if (
      isPasting ||
      (!key.ctrl && !key.meta && input.length > 0 && !key.backspace && !key.delete)
    )
      paste.push(input);
  });
  usePaintAtOnce(`${title}\n${at}\n${choices.map(({ text }) => text).join("\n")}`);
  const room = Math.max(LEAST_ROWS, rows - OTHER_ROWS - facts.length - lines.length);
  const from = Math.min(Math.max(0, at - room + 1), Math.max(0, choices.length - room));
  const width = Math.max(8, columns - 4);
  const fit = (text: string): string =>
    cellWidth(text) <= width ? text : `${headOf(text, width - 1)}…`;
  return (
    <Box flexDirection="column" paddingLeft={2} marginTop={1}>
      <Text bold>{fit(title)}</Text>
      {facts.map((fact) => (
        <Text key={fact} color={theme.muted}>
          {fit(fact)}
        </Text>
      ))}
      <DiffLines theme={theme} rows={lines} indent={0} />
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
