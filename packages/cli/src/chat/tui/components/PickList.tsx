/**
 * One list to choose from: Up and Down move, Enter takes the marked line, Esc goes one step back, and typing leaves only the lines that
 * hold what was typed. Up on the first line goes to the last one and back. The mark stays on its line when others come or go.
 */
import { Box, Text, useStdout } from "ink";
import { useRef, useState } from "react";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { useLiveState } from "../live-state.js";
import { mayBeKey, useKeyPieces } from "../open-field.js";
import { parseMouseEvent } from "../mouse.js";
import { filterChunkText, usePickerInput, type PickerKeyOutcome } from "../picker-input.js";
import { mayStillBeHeld, terminalQuietBefore, wasPressedAgain } from "../terminal-input-guard.js";
import type { WithTheme } from "../types.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";
import { useShownAt } from "../use-shown-at.js";
import { notYet } from "./approval-keys.js";
import { ChoiceHint, markOf, moreInList } from "./choice-hint.js";
import { modelPickerRowBudget } from "./model-picker-window.js";

export interface PickRow {
  readonly id: string;
  readonly words: string;
  /** Beside the words, quiet. */
  readonly more?: string;
  /** What `more` says has to be done first. */
  readonly warns?: boolean;
  /** Typed text alone does not mark the line: it takes Down and Enter. */
  readonly byArrowOnly?: boolean;
  /** The words that find the line; without them its `words` and `more`. */
  readonly found?: string;
}

/** From this many lines on, the list says that typing searches it. */
const SEARCHED_FROM = 10;
/** Room, title, the line of what is typed, room, how many more there are, room, hint. */
const FIXED_ROWS = 7;

/** The lines that hold every word of `typed`, those that begin with it first. */
export function searchRows(rows: readonly PickRow[], typed: string): readonly PickRow[] {
  const words = typed.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return rows;
  const holding = rows.filter((row) => {
    const text = (row.found ?? `${row.words} ${row.more ?? ""}`).toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const starts = (row: PickRow): boolean => row.words.toLowerCase().startsWith(words[0]!);
  return [...holding.filter(starts), ...holding.filter((row) => !starts(row))];
}

export interface PickListProps extends WithTheme {
  readonly title: string;
  /** One quiet line below the title. */
  readonly note?: string | undefined;
  readonly rows: readonly PickRow[];
  /** Below the others, also while something is searched. */
  readonly lastRows?: readonly PickRow[];
  /** The lines for a typed text, where more than `rows` can be found. */
  readonly search?: (typed: string) => readonly PickRow[];
  readonly nothingFound?: string;
  /** The line that is marked at first; without it the first one. */
  readonly startAt?: string | undefined;
  /** Text that is searched from the start, and who keeps what is typed. */
  readonly typed?: string;
  readonly onTyped?: (text: string) => void;
  /** Rows of the terminal; without it the terminal is asked. */
  readonly terminalRows?: number | undefined;
  readonly columns?: number | undefined;
  /** The list opened by itself, so the person may be typing a message: an Enter that comes with other keys takes nothing. */
  readonly openedItself?: boolean;
  readonly onPick: (id: string, typed: string) => PickerKeyOutcome;
  readonly onBack: () => void;
}

export function PickList({
  theme,
  title,
  note,
  rows,
  lastRows = [],
  search,
  nothingFound = "Nothing with this name.",
  startAt,
  terminalRows,
  columns,
  openedItself = false,
  typed: typedBefore = "",
  onTyped,
  onPick,
  onBack,
}: PickListProps) {
  const { stdout } = useStdout();
  const [typed, setTyped, liveTyped] = useLiveState(typedBefore);
  const [marked, setMarked, liveMarked] = useLiveState<string | undefined>(
    typedBefore === "" ? startAt : undefined,
  );
  const [said, setSaid] = useState<string | undefined>(undefined);
  const shownAt = useShownAt();
  const moved = useRef(false);
  const isPieceOfKey = useKeyPieces();

  const linesFor = (text: string): readonly PickRow[] =>
    text.trim() === "" ? rows : (search?.(text) ?? searchRows(rows, text));
  /** The marked line; -1 when typed text found nothing that it could mark. */
  const indexIn = (lines: readonly PickRow[], id: string | undefined, text: string): number => {
    const at = lines.findIndex((row) => row.id === id);
    if (at >= 0 || text.trim() === "") return Math.max(0, at);
    return lines.findIndex((row) => row.byArrowOnly !== true && !lastRows.includes(row));
  };
  const type = (text: string): void => {
    setTyped(text);
    onTyped?.(text);
    setMarked(undefined);
  };

  usePickerInput((ch, key, pasted) => {
    setSaid(undefined);
    const lines = [...linesFor(liveTyped()), ...lastRows];
    const at = indexIn(lines, liveMarked(), liveTyped());
    const move = (to: number): void => {
      moved.current = true;
      setMarked(lines[Math.min(Math.max(0, to), lines.length - 1)]?.id);
    };
    const take = (): PickerKeyOutcome => {
      const row = lines[at];
      return row === undefined ? undefined : onPick(row.id, liveTyped().trim());
    };
    if (!pasted && (key.escape || (key.ctrl && ch === "c"))) {
      if (key.escape && liveTyped() !== "") {
        type("");
        return "drop";
      }
      onBack();
      return "closed";
    }
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") move(at - 1);
      else if (mouse.kind === "wheel-down") move(at + 1);
      return undefined; // where a click falls is not known here, so it takes nothing
    }
    if (key.upArrow) move(at <= 0 ? lines.length - 1 : at - 1);
    else if (key.downArrow) move(at === lines.length - 1 ? 0 : at + 1);
    else if (key.pageUp) move(at - 10);
    else if (key.pageDown) move(at + 10);
    else if (key.return) {
      const held = mayStillBeHeld();
      const isArmed = consentShortcutsArmed({
        shownMs: Date.now() - shownAt.current,
        keyHeld: held,
        again: wasPressedAgain(),
      });
      if (
        openedItself &&
        (!isArmed || (!moved.current && terminalQuietBefore() < TYPING_PAUSE_MS))
      ) {
        setSaid(notYet("Enter", 0));
        return "drop";
      }
      return take();
    } else if (key.backspace || key.delete) type(Array.from(liveTyped()).slice(0, -1).join(""));
    else if (key.ctrl && ch === "u") type("");
    else if (!key.ctrl && !key.meta && !key.tab) {
      const text = filterChunkText(ch);
      if (text === undefined || (text === "/" && liveTyped() === "")) return undefined; // `/` began a search in the lists of before
      const next = liveTyped() + text;
      if (isPieceOfKey(mayBeKey(next), text)) {
        type("");
        setSaid("That looks like a key, so it is not shown here. This is a list of names.");
        return "drop";
      }
      type(next.trimStart());
    }
    return undefined;
  });

  const lines = linesFor(typed);
  const all = [...lines, ...lastRows];
  const at = indexIn(all, marked, typed);
  const budget =
    modelPickerRowBudget(terminalRows ?? stdout?.rows) -
    FIXED_ROWS -
    lastRows.length -
    (note === undefined ? 0 : 1);
  const count = Math.min(lines.length, Math.max(1, budget));
  const start = Math.min(
    Math.max(0, Math.min(at, lines.length - 1) - Math.floor(count / 2)),
    Math.max(0, lines.length - count),
  );
  const shown = lines.slice(start, start + count);
  const width = Math.max(8, Math.min((columns ?? stdout?.columns ?? 80) - 2, 100));
  const wordsWidth = Math.min(
    Math.max(0, ...shown.filter((row) => row.more !== undefined).map((row) => row.words.length)),
    Math.floor(width * 0.6),
  );
  /** The same number wherever the mark stands: the line under the list says it all the time, and not only above its end. */
  const hidden = lines.length - shown.length;
  const isSearched = typed !== "" || lines.length + lastRows.length >= SEARCHED_FROM;

  const line = (row: PickRow): React.ReactNode => {
    const isMarked = all[at]?.id === row.id;
    return (
      <Text key={row.id} wrap="truncate-end">
        <Text color={theme.accentBright}>{markOf(isMarked)}</Text>
        <Text color={theme.text} bold={isMarked}>
          {row.more === undefined ? row.words : row.words.padEnd(wordsWidth)}
        </Text>
        {row.more === undefined ? null : (
          <Text color={row.warns === true ? theme.warn : theme.muted}>{`  ${row.more}`}</Text>
        )}
      </Text>
    );
  };

  return (
    <Box flexDirection="column" marginTop={1} paddingX={1} width={width + 2}>
      <Text color={theme.text} bold wrap="truncate-end">
        {title}
      </Text>
      {note === undefined ? null : (
        <Text color={theme.muted} wrap="truncate-end">
          {note}
        </Text>
      )}
      {isSearched && (typed !== "" || hidden === 0) ? (
        <Text color={typed === "" ? theme.dim : theme.text} wrap="truncate-start">
          {typed === "" ? "Type to search" : `Search: ${typed}▏`}
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {lines.length === 0 ? (
          <Text color={theme.muted}>{`  ${nothingFound}`}</Text>
        ) : (
          shown.map(line)
        )}
        {hidden > 0 ? (
          <Text color={theme.dim} wrap="truncate-end">{`  ${typed === "" ? moreInList(hidden) : `${hidden} more`}`}</Text>
        ) : null}
        {lastRows.map(line)}
      </Box>
      <Box marginTop={1}>
        {said === undefined ? <ChoiceHint theme={theme} /> : <Text color={theme.warn}>{said}</Text>}
      </Box>
    </Box>
  );
}
