/**
 * One screen that is chosen from: a title, perhaps a dim line or two, the lines to choose, one hint. Up and Down move the mark, Enter takes
 * the marked line, Esc goes back; 1 to 9 take a line at once, as before. A list longer than the room moves with its mark.
 */
import { Box, Text } from "ink";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ownField } from "../../../own-fields.js";
import { cellWidth, padToCells } from "../../cell-width.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import { PASTE_PAUSE_MS } from "./BottomList.js";
import { pastedText } from "../terminal-input.js";
import type { WithTheme } from "../types.js";
import { CHOICE_HINT, ChoiceHint, markOf } from "./choice-hint.js";
import { modelPickerAction } from "./ModelPicker.js";

export interface ChoiceLine<Value> {
  readonly value: Value;
  readonly words: string;
  /** What the line means, dim beside it. */
  readonly more?: string | undefined;
}

export interface ChoiceScreenProps<Value> extends WithTheme {
  readonly title: string;
  /** The title says that something is wrong. */
  readonly isWarning?: boolean;
  /** Dim, below the title: what must be known before one chooses. */
  readonly notes?: readonly string[];
  /** What the screen shows besides, above its lines. */
  readonly children?: ReactNode;
  readonly lines: readonly ChoiceLine<Value>[];
  /** The line that is marked when the screen opens; the first one without it. */
  readonly marked?: Value | undefined;
  /** The width of the window. */
  readonly columns?: number | undefined;
  /** How many of the lines have room. */
  readonly room?: number | undefined;
  /** Without them: for a question where a digit typed too much must not answer. */
  readonly digits?: boolean;
  /**
   * Letters that took a line before there were lines. They still do, and nothing on the screen names them: so never for a line that writes,
   * deletes or starts something, which a typed word would do by accident.
   */
  readonly letters?: Readonly<Record<string, Value>>;
  readonly hint?: string;
  /** Called with the line that gets the mark, for a screen that shows at once what the line does. */
  readonly onMark?: (value: Value) => void;
  /** A key may come before the screen could be read. What this returns is said in the place of the hint, and nothing is chosen. */
  readonly tooEarly?: (value: Value, key: string) => string | undefined;
  /** "stays": the screen stays open after this choice. */
  readonly onChoose: (value: Value) => "stays" | void;
  readonly onBack: () => void;
  /**
   * Text is the begin of a message, and goes there. The caller closes the screen; an Enter behind it chooses nothing. A paste comes
   * whole, with its lines.
   */
  readonly onText?: (text: string, isPaste: boolean) => void;
}

/** The part of a list that has room, with the marked line always in it. */
export function linesInView(
  total: number,
  marked: number,
  room: number,
): { readonly start: number; readonly end: number } {
  const count = Math.max(1, Math.min(total, room));
  const start = Math.max(0, Math.min(marked - Math.floor(count / 2), total - count));
  return { start, end: start + count };
}

export function ChoiceScreen<Value>({
  theme,
  title,
  isWarning = false,
  notes = [],
  children,
  lines,
  marked,
  columns,
  room = Infinity,
  digits = true,
  letters,
  hint = CHOICE_HINT,
  onMark,
  tooEarly,
  onChoose,
  onBack,
  onText,
}: ChoiceScreenProps<Value>) {
  const [sel, setSel, liveSel] = useLiveState(
    Math.max(
      0,
      lines.findIndex((line) => line.value === marked),
    ),
  );
  const [early, setEarly] = useState<string | undefined>(undefined);
  const isTyping = useRef(false);
  const paste = useRef<{ text: string; pause?: NodeJS.Timeout }>({ text: "" });
  const givePaste = (): void => {
    clearTimeout(paste.current.pause);
    const text = pastedText(paste.current.text);
    paste.current = { text: "" };
    if (text.trim() === "") return;
    isTyping.current = true;
    onText?.(text, true);
  };
  const latestGive = useRef(givePaste);
  latestGive.current = givePaste;
  useEffect(() => () => clearTimeout(paste.current.pause), []);
  usePickerInput(
    (ch, key, pasted) => {
      if (onText !== undefined && pasted) {
        clearTimeout(paste.current.pause);
        // For an end that never comes.
        const pause = setTimeout(() => latestGive.current(), PASTE_PAUSE_MS);
        paste.current = { text: paste.current.text + ch, pause };
        return undefined;
      }
      if (paste.current.text !== "") givePaste();
      const isText = !key.ctrl && !key.meta && !key.return && /^[^\p{Cc}]+$/u.test(ch);
      if (onText !== undefined && isText && (isTyping.current || ch.trim() !== "")) {
        isTyping.current = true;
        onText(ch, false);
        return undefined;
      }
      if (isTyping.current) return "drop";
      if (pasted) return "for-message";
      if (!digits && /^\d$/u.test(ch)) return "drop";
      const choose = (value: Value): "closed" | undefined => {
        const why = tooEarly?.(value, key.return ? "Enter" : ch);
        setEarly(why);
        return why !== undefined || onChoose(value) === "stays" ? undefined : "closed";
      };
      const letter =
        key.ctrl || key.meta
          ? undefined
          : letters === undefined
            ? undefined
            : ownField(letters, ch.toLowerCase());
      if (letter !== undefined) return choose(letter);
      const action = modelPickerAction(ch, key, liveSel(), lines.length);
      if (action.kind === "move") {
        const next = liveSel() + action.delta;
        setSel(next);
        setEarly(undefined);
        if (lines[next] !== undefined) onMark?.(lines[next].value);
      } else if (action.kind === "cancel") {
        onBack();
        return "closed";
      } else if (action.kind === "select") {
        const line = lines[action.index];
        return line === undefined ? "drop" : choose(line.value);
      } else if (ch.length > 0) return "drop"; // typed text, and the Enter that ends it, is not for this list
      return undefined;
    },
    { breaksAreText: () => onText !== undefined, onPasteEnd: givePaste },
  );
  return (
    <ChoiceView
      theme={theme}
      title={title}
      isWarning={isWarning}
      notes={notes}
      lines={lines}
      marked={sel}
      columns={columns}
      room={room}
      hint={hint}
      early={early}
    >
      {children}
    </ChoiceView>
  );
}

export interface ChoiceViewProps extends WithTheme {
  readonly title: string;
  readonly isWarning?: boolean;
  readonly notes?: readonly string[];
  readonly children?: ReactNode;
  readonly lines: readonly { readonly words: string; readonly more?: ReactNode }[];
  /** Which line has the mark. */
  readonly marked: number;
  readonly columns?: number | undefined;
  readonly room?: number | undefined;
  readonly hint?: string;
  /** Why the last key did nothing, in the place of the hint. */
  readonly early?: string | undefined;
}

/** The picture of such a screen, for one whose keys do more than {@link ChoiceScreen} knows. */
export function ChoiceView({
  theme,
  title,
  isWarning = false,
  notes = [],
  children,
  lines,
  marked,
  columns,
  room = Infinity,
  hint = CHOICE_HINT,
  early,
}: ChoiceViewProps) {
  const width = Math.max(
    0,
    ...lines
      .filter(({ more }) => more !== undefined && more !== "")
      .map(({ words }) => cellWidth(words)),
  );
  const { start, end } = linesInView(lines.length, marked, room);
  return (
    <Box
      flexDirection="column"
      paddingX={2}
      marginTop={1}
      {...(columns !== undefined ? { width: Math.max(8, columns) } : {})}
    >
      <Text color={isWarning ? theme.warn : theme.text} bold>
        {title}
      </Text>
      {notes.map((note) => (
        <Text key={note} color={theme.muted}>
          {note}
        </Text>
      ))}
      {children}
      <Box flexDirection="column" marginTop={1}>
        {lines.slice(start, end).map(({ words, more }, offset) => {
          const isMarked = start + offset === marked;
          return (
            <Text key={start + offset} wrap="truncate-end">
              <Text color={theme.accentBright}>{markOf(isMarked)}</Text>
              <Text color={theme.text} bold={isMarked}>
                {more === undefined || more === "" ? words : padToCells(words, width)}
              </Text>
              {more === undefined || more === "" ? null : (
                <Text color={theme.muted}>
                  {"  "}
                  {more}
                </Text>
              )}
            </Text>
          );
        })}
      </Box>
      <Box marginTop={1}>
        {early !== undefined ? (
          <Text color={theme.warn}>{early}</Text>
        ) : (
          <ChoiceHint
            theme={theme}
            text={lines.length > end - start ? `${hint} · ${marked + 1} of ${lines.length}` : hint}
          />
        )}
      </Box>
    </Box>
  );
}
