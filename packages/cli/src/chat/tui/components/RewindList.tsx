/**
 * `/rewind`: the person's own messages, the newest first. Enter on one asks what goes back to before it: the chat and the
 * files, or only the chat. What stays as it is stands in the question, so that a yes brings no surprise.
 */
import { Box, Text } from "ink";
import { useState } from "react";
import { cutToCells } from "../../cell-width.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import {
  firstWords,
  rewindFilesInWords,
  type RewindFiles,
  type RewindPoint,
} from "../../rewind-list.js";
import { named } from "../../edit-history-step.js";
import type { WithTheme } from "../types.js";
import { ChoiceHint, markOf } from "./choice-hint.js";
import { modelPickerAction } from "./ModelPicker.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";

export interface RewindListProps extends WithTheme {
  /** The newest first. */
  readonly points: readonly RewindPoint[];
  /** What would happen to the files; asked when a message is chosen. */
  readonly filesOf: (point: RewindPoint) => RewindFiles;
  readonly columns: number;
  readonly rows: number;
  /** `files`: what the question showed, or undefined for the chat alone. */
  readonly onChoose: (point: RewindPoint, files: RewindFiles | undefined) => void;
  readonly onCancel: () => void;
}

type Answer = "both" | "chat" | "no";

/** The rows around the list: its question, two empty ones, the hint, and the message box with the two rows below it. */
const ROWS_AROUND = 10;
const SHOWN_AT_MOST = 15;
const WORDS_AT_MOST = 60;

export function RewindList({
  theme,
  points,
  filesOf,
  columns,
  rows,
  onChoose,
  onCancel,
}: RewindListProps) {
  const [sel, setSel, liveSel] = useLiveState(0);
  const [asked, setAsked, liveAsked] = useLiveState<
    { readonly point: RewindPoint; readonly files: RewindFiles } | undefined
  >(undefined);
  const [answer, setAnswer, liveAnswer] = useLiveState(0);
  const [isTooEarly, setTooEarly] = useState(false);
  // A second Enter, or one that is held down, was meant for the list and answers nothing here.
  const clock = usePromptClock(asked === undefined ? "list" : `question ${asked.point.turn}`);
  const answersTo = (question: typeof asked): readonly Answer[] =>
    question === undefined || question.files.back.length + question.files.gone.length === 0
      ? ["chat", "no"]
      : ["both", "chat", "no"];

  usePickerInput((ch, key, pasted) => {
    if (pasted) return "for-message";
    if (/^\d$/u.test(ch)) return "drop";
    const question = liveAsked();
    const answers = answersTo(question);
    const action = modelPickerAction(
      ch,
      key,
      question === undefined ? liveSel() : liveAnswer(),
      question === undefined ? points.length : answers.length,
    );
    if (action.kind === "move") {
      clock.tookKey();
      if (question === undefined) setSel(liveSel() + action.delta);
      else setAnswer(liveAnswer() + action.delta);
      return undefined;
    }
    if (action.kind === "cancel") {
      if (question !== undefined) {
        setAsked(undefined);
        return undefined;
      }
      onCancel();
      return "closed";
    }
    if (action.kind !== "select") return "drop"; // typed text, and the Enter that ends it, is not for this list
    if (clock.shownMs() < QUESTION_NEW_MS || (question !== undefined && clock.keyHeld())) {
      setTooEarly(question !== undefined);
      return "drop";
    }
    clock.tookKey();
    if (question === undefined) {
      const point = points[action.index]!;
      setAnswer(0);
      setTooEarly(false);
      setAsked({ point, files: filesOf(point) });
      return "drop"; // an Enter in the same read came before the question was on the screen
    }
    const said = answers[action.index]!;
    clock.answered();
    if (said === "no") onCancel();
    else onChoose(question.point, said === "both" ? question.files : undefined);
    return "closed";
  });
  usePaintAtOnce(JSON.stringify([sel, asked?.point.turn, answer, isTooEarly]));

  const width = Math.max(20, Math.min(columns - 4, 100));
  if (asked !== undefined) {
    const { files } = asked;
    const more: Readonly<Record<Answer, string>> = {
      both: rewindFilesInWords(files),
      chat: "the files stay as they are",
      no: "",
    };
    const words: Readonly<Record<Answer, string>> = {
      both: "Chat and files",
      chat: "Only the chat",
      no: "Not now",
    };
    return (
      <Box flexDirection="column" marginTop={1} paddingX={2} width={columns}>
        <Text color={theme.text} bold wrap="truncate-end">
          {`Go back to before "${firstWords(asked.point.text, Math.max(10, width - 24))}"?`}
        </Text>
        {files.stays.map((line) => (
          <Text key={line} color={theme.muted}>
            {line}
          </Text>
        ))}
        <Box flexDirection="column" marginTop={1}>
          {answersTo(asked).map((one, index) => (
            <Text key={one} wrap="truncate-end">
              <Text color={theme.accentBright}>{markOf(index === answer)}</Text>
              <Text color={theme.text} bold={index === answer}>
                {more[one] === "" ? words[one] : words[one].padEnd(words.both.length)}
              </Text>
              <Text color={theme.muted}>{more[one] === "" ? "" : `  ${more[one]}`}</Text>
            </Text>
          ))}
        </Box>
        <Box marginTop={1}>
          <ChoiceHint
            theme={theme}
            {...(isTooEarly ? { text: "That was too early: press Enter again · Esc back" } : {})}
          />
        </Box>
      </Box>
    );
  }

  const room = Math.max(3, Math.min(SHOWN_AT_MOST, rows - ROWS_AROUND));
  const from = Math.max(0, Math.min(sel - Math.floor(room / 2), points.length - room));
  const shown = points.slice(from, from + room);
  const wordsWidth = Math.min(
    WORDS_AT_MOST,
    Math.max(16, width - 2 - (shown.some(({ files }) => files.length > 0) ? 26 : 0)),
  );
  return (
    <Box flexDirection="column" marginTop={1} paddingX={2} width={columns}>
      <Text color={theme.text} bold>
        Go back to before which message?
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {shown.map((point, index) => {
          const isMarked = from + index === sel;
          const words = cutToCells(firstWords(point.text, 200), wordsWidth);
          return (
            <Text key={point.turn} wrap="truncate-end">
              <Text color={theme.accentBright}>{markOf(isMarked)}</Text>
              <Text color={theme.text} bold={isMarked}>
                {words}
              </Text>
              <Text color={theme.muted}>
                {point.files.length === 0 ? "" : `  changed ${named(point.files)}`}
              </Text>
            </Text>
          );
        })}
      </Box>
      <Box marginTop={1}>
        <ChoiceHint theme={theme} />
      </Box>
    </Box>
  );
}
