/**
 * `/rewind`: the person's own messages, the newest first. Enter on one asks what goes back to before it: the chat and the
 * files, or only the chat. What stays as it is stands in the question, so that a yes brings no surprise.
 */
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
import { ChoiceHint } from "./choice-hint.js";
import { insideFrame, ListFrame, ListNote, ListRow } from "./ListFrame.js";
import { modelPickerAction } from "./ModelPicker.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";

export interface RewindListProps extends WithTheme {
  /** The newest first. */
  readonly points: readonly RewindPoint[];
  /** Messages that another one took the place of, the newest first: that one stands above the others, and the older ones below them. */
  readonly replaced?: readonly string[];
  readonly onBringBack?: (nth: number) => void;
  /** What would happen to the files; asked when a message is chosen. */
  readonly filesOf: (point: RewindPoint) => RewindFiles;
  readonly columns: number;
  readonly rows: number;
  /** `files`: what the question showed, or undefined for the chat alone ("Revert chat, keep file changes"). */
  readonly onChoose: (point: RewindPoint, files: RewindFiles | undefined) => void;
  /**
   * Called with the reverted user prompt text whenever a rewind is confirmed (both
   * "Revert chat & restore files" and "Revert chat, keep file changes"), so the host can restore
   * the prompt directly into the composer for quick editing and resubmission (OpenCode PR #76246).
   */
  readonly onRestorePrompt?: (promptText: string, point: RewindPoint) => void;
  readonly onCancel: () => void;
  /** Text is the begin of a message and goes there; the caller closes the page. */
  readonly onText?: ((text: string, isPaste: boolean) => void) | undefined;
}

type Answer = "both" | "chat" | "no";

/** Explicit rewind confirmation choice labels (OpenCode PR #76246). */
export const REWIND_CHOICE_LABELS: Readonly<Record<Answer, string>> = {
  both: "Revert chat & restore files",
  chat: "Revert chat, keep file changes",
  no: "Not now",
};

/** Extract the user prompt text to restore into the composer when rewinding to `point`. */
export function rewindRestorePromptOf(point: RewindPoint): string {
  return point.text;
}

/** The rows around the list: an empty one, the frame, its question, the hint, and the message box with the rows below it. */
const ROWS_AROUND = 10;
const SHOWN_AT_MOST = 15;
const WORDS_AT_MOST = 60;

export function RewindList({
  theme,
  points,
  replaced = [],
  onBringBack,
  filesOf,
  columns,
  rows,
  onChoose,
  onRestorePrompt,
  onCancel,
  onText,
}: RewindListProps) {
  /** Every line: a message to go back to, or the place in `replaced` of one that can come back. */
  const lines: readonly (RewindPoint | number)[] = [
    ...replaced.slice(0, 1).map(() => 0),
    ...points,
    ...replaced.slice(1).map((_, index) => index + 1),
  ];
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

  usePickerInput(
    (ch, key, pasted) => {
      if (pasted) return "for-message";
      if (/^\d$/u.test(ch)) return "drop";
      const question = liveAsked();
      const answers = answersTo(question);
      const action = modelPickerAction(
        ch,
        key,
        question === undefined ? liveSel() : liveAnswer(),
        question === undefined ? lines.length : answers.length,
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
        const point = lines[action.index]!;
        if (typeof point === "number") {
          clock.answered();
          onBringBack?.(point);
          return "closed";
        }
        setAnswer(0);
        setTooEarly(false);
        setAsked({ point, files: filesOf(point) });
        return "drop"; // an Enter in the same read came before the question was on the screen
      }
      const said = answers[action.index]!;
      clock.answered();
      if (said === "no") onCancel();
      else {
        onChoose(question.point, said === "both" ? question.files : undefined);
        onRestorePrompt?.(rewindRestorePromptOf(question.point), question.point);
      }
      return "closed";
    },
    { onText },
  );
  usePaintAtOnce(JSON.stringify([sel, asked?.point.turn, answer, isTooEarly]));

  const width = insideFrame(columns);
  if (asked !== undefined) {
    const { files } = asked;
    const more: Readonly<Record<Answer, string>> = {
      both: rewindFilesInWords(files),
      chat: "the files stay as they are",
      no: "",
    };
    const words = REWIND_CHOICE_LABELS;
    const labelWidth = Math.max(words.both.length, words.chat.length);
    return (
      <ListFrame
        theme={theme}
        title={`Go back to before "${firstWords(asked.point.text, Math.max(10, width - 24))}"?`}
        columns={columns}
        rows={rows}
        head={
          files.stays.length === 0
            ? null
            : files.stays.map((line) => (
                <ListNote key={line} theme={theme}>
                  {line}
                </ListNote>
              ))
        }
        foot={
          <ChoiceHint
            theme={theme}
            {...(isTooEarly ? { text: "That was too early: press Enter again · Esc back" } : {})}
          />
        }
      >
        {answersTo(asked).map((one, index) => (
          <ListRow
            key={one}
            theme={theme}
            isMarked={index === answer}
            words={more[one] === "" ? words[one] : words[one].padEnd(labelWidth)}
            more={more[one]}
          />
        ))}
      </ListFrame>
    );
  }

  const room = Math.max(3, Math.min(SHOWN_AT_MOST, rows - ROWS_AROUND));
  const from = Math.max(0, Math.min(sel - Math.floor(room / 2), lines.length - room));
  const shown = lines.slice(from, from + room);
  const wordsWidth = Math.min(
    WORDS_AT_MOST,
    Math.max(
      16,
      width -
        2 -
        (shown.some((line) => typeof line !== "number" && line.files.length > 0) ? 26 : 0),
    ),
  );
  return (
    <ListFrame
      theme={theme}
      title="Go back to before which message?"
      columns={columns}
      rows={rows}
      foot={<ChoiceHint theme={theme} />}
    >
      {shown.map((line, index) =>
        typeof line === "number" ? (
          <ListRow
            key={`back ${line}`}
            theme={theme}
            isMarked={from + index === sel}
            words={`Bring back "${cutToCells(firstWords(replaced[line]!, 200), wordsWidth)}" and its answer`}
            more=""
          />
        ) : (
          <ListRow
            key={line.turn}
            theme={theme}
            isMarked={from + index === sel}
            words={cutToCells(firstWords(line.text, 200), wordsWidth)}
            more={line.files.length === 0 ? "" : `changed ${named(line.files)}`}
          />
        ),
      )}
    </ListFrame>
  );
}
