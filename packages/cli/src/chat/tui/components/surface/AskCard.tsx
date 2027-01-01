/**
 * The one form of every question: the title with the amber star beside it, what one has to know, the answers, the keys. "You" stands in the
 * margin beside the marked answer. It stands in the place of the message box, whole, in one picture. The words, their order and the first
 * mark are given: a question of permission hands in the ones that the program has, letter by letter. ApprovalOverlay plans its rows itself, on
 * {@link import("./QuestionCard.js").QuestionCard}; it looks the same.
 */
import { Text } from "ink";
import type { ReactNode } from "react";
import { FROM_ROWS, isLowWindow, pageColumns } from "../../page.js";
import type { WithTheme } from "../../types.js";
import { foldWords } from "./fold.js";
import { HintRow } from "./HintRow.js";
import { keysOf } from "./keys.js";
import { ChosenRow, onPlate } from "./MarkedRow.js";
import { usePlace } from "./place.js";
import { RaisedRow } from "./RaisedRow.js";
import { Row, type Piece } from "./Row.js";
import { Surface } from "./Surface.js";
import { wordsWidth, type Wording } from "./Words.js";

/** Below this height a question has no empty row at all: each one belongs to what has to be read. */
const CROWDED_ROWS = FROM_ROWS.twoRows;
/** With fewer cells beside the answers what they mean stands below them. */
const FEWEST_BESIDE = 30;

export interface Answer {
  readonly words: string;
  /** What it means, quiet, behind it. */
  readonly more?: string | undefined;
}

export interface AskCardProps extends WithTheme {
  readonly columns?: number | undefined;
  /** Of the window: a low one has no empty rows inside. */
  readonly rows?: number | undefined;
  readonly title: string;
  /** Quiet words behind the title, `2 lines added, 1 removed`, or `atRight` at the edge, `1 of 3`. */
  readonly note?: Wording | undefined;
  readonly isNoteAtRight?: boolean;
  /** What one has to know before one answers: whole sentences. */
  readonly why?: readonly Wording[];
  /** The text or the changed lines that it is about, as rows that stand on a surface. */
  readonly children?: ReactNode;
  readonly answers: readonly (Answer | string)[];
  readonly marked: number;
  /** False while Enter does not count yet: no answer is marked, nobody stands beside one, and the keys are quiet. */
  readonly isReady?: boolean;
  /** The row that invites words of one's own: `Or write what it should do instead.` */
  readonly instead?: string | undefined;
  /** These words, with the cursor behind them, in place of `instead`. No answer is marked then. */
  readonly typed?: string | undefined;
  /** {@link keysOf}, `enter: "answers"`. While one writes: what Enter and Backspace do. */
  readonly keys?: readonly string[];
}

export function AskCard({
  theme,
  columns,
  rows,
  title,
  note,
  isNoteAtRight = false,
  why = [],
  children,
  answers,
  marked,
  isReady = true,
  instead,
  typed,
  keys = keysOf({ enter: "answers", esc: ": no" }),
}: AskCardProps) {
  const isLow = isLowWindow(rows);
  return (
    <Surface theme={theme} columns={columns} isTight={isLow} hasEdges hasKeys hasGap={false}>
      <InsideAsk
        theme={theme}
        title={title}
        note={note}
        isNoteAtRight={isNoteAtRight}
        why={why}
        answers={answers}
        marked={isReady && typed === undefined ? marked : undefined}
        isReady={isReady}
        instead={instead}
        typed={typed}
        keys={keys}
        isLow={isLow}
        isCrowded={rows !== undefined && rows < CROWDED_ROWS}
      >
        {children}
      </InsideAsk>
    </Surface>
  );
}

function InsideAsk({
  theme,
  title,
  note,
  isNoteAtRight = false,
  why = [],
  children,
  answers,
  marked,
  isReady,
  instead,
  typed,
  keys = [],
  isLow,
  isCrowded,
}: Omit<AskCardProps, "marked" | "rows" | "columns"> & {
  readonly marked: number | undefined;
  readonly isLow: boolean;
  readonly isCrowded: boolean;
}) {
  const place = usePlace(undefined);
  const cells = place.room;
  const gap = isLow ? null : <Text> </Text>;
  // The answers stay apart from what is asked and from the last rows for as long as a window has the rows.
  const apart = isCrowded ? null : <Text> </Text>;
  const titles = foldWords(title, cells);
  const said = why.flatMap((words) => foldWords(words, pageColumns(cells)));
  const all = answers.map((answer) => (typeof answer === "string" ? { words: answer } : answer));
  const moreAt =
    Math.max(0, ...all.map(({ words, more }) => (more === undefined ? 0 : wordsWidth(words)))) + 3;
  const hasBody = children !== undefined && children !== null && children !== false;
  return (
    <>
      {titles.map((words, at) => (
        <RaisedRow
          key={at}
          theme={theme}
          title={words}
          asks={at === 0}
          isNoteBeside={!isNoteAtRight}
          {...(note !== undefined && at === (isNoteAtRight ? 0 : titles.length - 1)
            ? { note }
            : {})}
        />
      ))}
      {said.length > 0 || hasBody ? gap : null}
      {said.map((words, at) => (
        <Row key={at} theme={theme} pieces={[{ at: 0, words, tone: "text" }]} />
      ))}
      {said.length > 0 && hasBody ? gap : null}
      {children}
      {said.length > 0 || hasBody ? apart : gap}
      {all.map((answer, at) => (
        <AnswerRows
          key={at}
          theme={theme}
          answer={answer}
          moreAt={moreAt}
          cells={cells}
          isMarked={at === marked}
        />
      ))}
      {typed === undefined && instead === undefined ? gap : apart}
      {typed !== undefined
        ? foldWords(
            [
              { text: typed, tone: "bright" },
              { text: "▏", tone: "accent" },
            ],
            cells,
          ).map((words, at) => <Row key={at} theme={theme} pieces={[{ at: 0, words }]} />)
        : instead === undefined
          ? null
          : foldWords(instead, cells).map((words, at) => (
              <Row key={at} theme={theme} pieces={[{ at: 0, words, tone: "muted" }]} />
            ))}
      <HintRow theme={theme} hints={keys} isQuiet={isReady === false} />
    </>
  );
}

/** One answer, whole: its words go on below, two columns further in; what it means goes on below its own first word, or below the answer in a narrow window. */
function AnswerRows({
  theme,
  answer,
  moreAt,
  cells,
  isMarked,
}: WithTheme & {
  readonly answer: Answer;
  readonly moreAt: number;
  readonly cells: number;
  readonly isMarked: boolean;
}) {
  const { words, more } = answer;
  const isBeside = more !== undefined && cells - moreAt >= FEWEST_BESIDE;
  const own =
    foldWords(words, cells).length <= 1
      ? [words]
      : foldWords(words, cells - 2).map((row) => row.map(({ text }) => text).join(""));
  const mean =
    more === undefined
      ? []
      : foldWords(more, Math.max(8, isBeside ? cells - moreAt : cells - 2)).map((row) =>
          row.map(({ text }) => text).join(""),
        );
  const rows: Piece[][] = own.map((text, at) => [
    {
      at: at === 0 ? 0 : 2,
      words: text,
      tone: isMarked ? "plateInk" : "text",
      bold: isMarked ? true : undefined,
    },
  ]);
  mean.forEach((text, at) => {
    const piece: Piece = {
      at: isBeside ? moreAt : 2,
      words: isMarked ? onPlate(theme, text) : text,
      tone: isMarked ? "plateInkQuiet" : "muted",
    };
    const row = isBeside ? rows[at] : undefined;
    if (row === undefined) rows.push([piece]);
    else row.push(piece);
  });
  return rows.map((pieces, at) => (
    <ChosenRow key={at} theme={theme} pieces={pieces} isMarked={isMarked} isFirst={at === 0} />
  ));
}
