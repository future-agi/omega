import { CHOICE_HINT, markOf } from "./choice-hint.js";
import { Box, Text, useStdout } from "ink";
import { useEffect, useRef, useState } from "react";
import { type AccessChoice, choiceWords } from "../../ended-access.js";
import { ENTER_KEY } from "../consent-gesture.js";
import { useLiveState } from "../live-state.js";
import type { WithTheme } from "../types.js";
import { planAccessCard, TOO_SMALL_TO_CHOOSE } from "./access-card-layout.js";
import { approvalTypedRow } from "./approval-card-text.js";
import { keyNotUsedNotice } from "./approval-keys.js";
import { useQuestionKeys } from "./use-question-keys.js";
import { usePaintAtOnce } from "./use-shown-ms.js";

export interface AccessEndedCardProps extends WithTheme {
  /** The last one is "Not now". The mark opens on it, or on the first model when the provider refused its default. */
  readonly choices: readonly AccessChoice[];
  /** How many messages wait for the choice. */
  readonly waits: number;
  readonly onChoose: (choice: AccessChoice) => void;
  /** What the person was typing when the card came: it belongs to the message box. */
  readonly onStrayInput: (text: string) => void;
  /** Backspace in the message box. */
  readonly onStrayErase?: () => void;
  /** What stands in the message box. */
  readonly draft: () => string;
  /** The size of the window. */
  readonly columns?: number;
  readonly rows?: number;
  /** After how long a card that nobody touches waits for the provider by itself. */
  readonly waitsAfterMs?: number;
}

const WAITS_AFTER_MS = 20_000;

const TITLE = "How do you want to go on?";
/** Said when Enter came before the marked choice stood whole on a small card. */
const READ_FIRST = "read the marked one, then press ⏎";
const KEYS = CHOICE_HINT;

const isInstead = (choice: AccessChoice | undefined): boolean =>
  choice?.kind === "go-on" && choice.insteadOfDefault === true;

/** What the card marks itself: with it nobody else reads the message, and nobody else pays. */
const isMarkedByCard = (choice: AccessChoice | undefined): boolean =>
  choice?.kind === "again" || isInstead(choice);

/**
 * The ways on after a sign-in, a key or a plan ended. It comes while the person may be typing, or stands there before the
 * first message, and one of the ways changes who pays: so it opens on "Not now", a number only marks its row, and text
 * never chooses. The rest are the rules of every question (consent-gesture.ts). Another model in the place of a refused
 * default changes nothing about who pays, so there one key is enough. The same for a provider that is busy: the card opens on
 * waiting for it, and does that by itself when nobody touches it. In a small window only the marked choice stands whole
 * (access-card-layout.ts), and Enter takes no choice that was cut.
 */
export function AccessEndedCard({
  theme,
  choices,
  waits,
  onChoose,
  onStrayInput,
  onStrayErase,
  draft,
  columns,
  rows,
  waitsAfterMs = WAITS_AFTER_MS,
}: AccessEndedCardProps) {
  const [first] = choices;
  const [at, setAt, readAt] = useLiveState(isMarkedByCard(first) ? 0 : choices.length - 1);
  const [isTouched, setIsTouched] = useState(false);
  const [line, setLine] = useState("");
  /** A number that still waits to be alone: its row is marked at once. */
  const [pressed, setPressed] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  /** The person has moved the mark: until then it stands where the card put it. */
  const moved = useRef(false);
  const { stdout } = useStdout();
  const say = (text: string | undefined): false => {
    setNotice(text);
    return false;
  };
  const choose = (row: number): boolean => {
    const choice = choices[row];
    if (choice === undefined) return false;
    clock.answered();
    onChoose(choice);
    return true;
  };
  const waiting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const waitByItself = useRef(() => {});
  waitByItself.current = () => void choose(0);
  const waitsByItself = first?.kind === "again" && first.byItself === true;
  useEffect(() => {
    if (!waitsByItself) return;
    waiting.current = setTimeout(() => waitByItself.current(), waitsAfterMs);
    return () => clearTimeout(waiting.current);
  }, [waitsByItself, waitsAfterMs]);
  /** Whether the person could read all of the choice before they took it. "Not now" changes nothing. */
  const wasRead = (row: number): boolean =>
    plan.whole || row === choices.length - 1 || (!plan.cut && row === shown && onScreen() === says);
  const take = (row: number): boolean =>
    wasRead(row) ? choose(row) : say(plan.cut ? TOO_SMALL_TO_CHOOSE : READ_FIRST);
  const { keys, clock } = useQuestionKeys({
    prompt: choices.map(({ label }) => label).join("\n"),
    isKey: (key) => /^\d$/u.test(key),
    draft,
    onStrayInput,
    onStrayErase,
    onInput: (input, withEnter) => {
      if (waiting.current !== undefined) {
        clearTimeout(waiting.current); // somebody is there
        waiting.current = undefined;
        setIsTouched(true);
      }
      switch (input.kind) {
        case "line":
          setLine(keys.line);
          setPressed(keys.pressed());
          return say(undefined);
        case "message":
          onStrayInput(input.text);
          return say(keyNotUsedNotice("", "typing", KEYS));
        case "key": {
          const row = Number(input.key) - 1;
          if (choices[row] === undefined) return say(`there is no ${input.key} here · ${KEYS}`);
          setPressed(undefined);
          moved.current = true;
          setAt(row);
          return withEnter ? take(row) : say(undefined);
        }
        case "words":
          keys.line = "";
          setLine("");
          onStrayInput(input.text);
          return say(keyNotUsedNotice(ENTER_KEY, "typing", KEYS));
        case "enter":
          // The card itself put the mark there: behind a message this Enter was meant for the message.
          if (!moved.current && isMarkedByCard(choices[readAt()]) && draft().trim().length > 0)
            return say(keyNotUsedNotice(ENTER_KEY, "typing", KEYS));
          return take(readAt());
        case "esc":
          return choose(choices.length - 1);
        case "move":
          moved.current = true;
          setAt((row) => Math.min(Math.max(0, row + input.delta), choices.length - 1));
          return say(undefined);
        case "unused":
          return say(keyNotUsedNotice(input.key, input.why, KEYS));
        default:
          return false;
      }
    },
  });
  const shown = pressed !== undefined && choices[Number(pressed) - 1] !== undefined ? Number(pressed) - 1 : at;
  const width = columns ?? stdout?.columns ?? 80;
  const drawn = (index: number, words: string): string => `${markOf(index === shown)}${words}`;
  const texts = choices.map((choice, index) => drawn(index, choiceWords(choice, waits)));
  const typed = line.trim().length > 0;
  const keysLine =
    waitsByItself && !isTouched
      ? `${KEYS} · after ${Math.round(waitsAfterMs / 1000)} s it waits by itself`
      : KEYS;
  const footer = typed
    ? `${approvalTypedRow(line, Math.max(8, width - 40))}  Enter: kept for your message`
    : (notice ?? keysLine);
  const plan = planAccessCard({
    texts,
    short: drawn(shown, choices[shown]?.label ?? ""),
    at: shown,
    title: TITLE,
    footer,
    says: footer !== keysLine,
    columns: width,
    rows: rows ?? stdout?.rows,
    draft: draft().trim().length > 0,
  });
  const says = JSON.stringify([shown, line, notice, plan]);
  const onScreen = usePaintAtOnce(says);
  // A text whose way of wrapping changes gets another key: Ink would keep the height that it had.
  const small = plan.whole ? "wrap" : "truncate-end";
  return (
    <Box flexDirection="column" paddingX={1}>
      {plan.title ? (
        <Text key={`title ${small}`} color={theme.text} bold wrap={small}>
          {TITLE}
        </Text>
      ) : null}
      {plan.shown.map((index) => (
        <Text
          key={`${choices[index]!.label} ${index === shown ? "wrap" : small}`}
          color={index === shown ? theme.accentBright : theme.text}
          bold={index === shown}
          wrap={index === shown ? "wrap" : small}
        >
          {index === shown ? plan.marked : texts[index]}
        </Text>
      ))}
      {plan.hidden > 0 && !plan.cut ? (
        <Text
          color={theme.dim}
          wrap="truncate-end"
        >{`  +${plan.hidden} more, ↑/↓ shows them`}</Text>
      ) : null}
      {plan.footer ? (
        <Text key={`keys ${small}`} color={theme.dim} wrap={small}>
          {plan.cut ? TOO_SMALL_TO_CHOOSE : footer}
        </Text>
      ) : null}
    </Box>
  );
}
