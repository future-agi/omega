/**
 * A row that can be chosen. Marked, it lies one step lighter from edge to edge, with ❯ in the accent before it and its words bright: the
 * one place where the keys go, on every screen the same. Where no surface can be drawn it is reversed. Not marked, it is the same row on
 * the surface below, in the same columns.
 */
import type { WithTheme } from "../../types.js";
import { rolesOf, type TuiTheme } from "../../theme.js";
import { PERSON_MARK } from "./marks.js";
import { usePlace } from "./place.js";
import { endingAt, Row, type Piece } from "./Row.js";
import { asWords, wordsWidth, type Tone, type Word, type Wording } from "./Words.js";

/** Three words of meaning keep their colour on the plate, everything else has one of its two inks. A reversed row has none: a colour would be a block there. */
const MEANS: ReadonlySet<Tone> = new Set(["good", "bad", "waits"]);

/** The same words as they stand on the marked row. */
export function onPlate(theme: TuiTheme, words: Wording): readonly Word[] {
  const { plate, plateInk, plateWaits } = rolesOf(theme);
  const isLost = plate !== undefined && plateWaits === plateInk; // no amber reads there: the word is bold in its place
  return asWords(words).map(({ text, tone, bold, underline }): Word => {
    const kept = plate !== undefined && tone !== undefined && MEANS.has(tone);
    return {
      text,
      ...(kept ? { tone } : {}),
      ...((kept && bold !== undefined) || (tone === "waits" && isLost)
        ? { bold: bold ?? true }
        : {}),
      ...(underline === undefined ? {} : { underline }),
    };
  });
}

/** One row of something that can be chosen, laid out by whoever knows its columns; a thing of several rows is marked in all of them. */
export function ChosenRow({
  theme,
  columns,
  pieces,
  isMarked,
  isFirst = true,
}: WithTheme & {
  readonly columns?: number | undefined;
  readonly pieces: readonly Piece[];
  readonly isMarked: boolean;
  /** The row with ❯. */
  readonly isFirst?: boolean;
}) {
  const hasPlate = rolesOf(theme).plate !== undefined;
  return (
    <Row
      theme={theme}
      columns={columns}
      fill={isMarked && hasPlate ? "plate" : undefined}
      isReversed={isMarked && !hasPlate}
      {...(isMarked && isFirst
        ? { sign: { text: PERSON_MARK, tone: hasPlate ? "accent" : "text", bold: true } }
        : {})}
      pieces={pieces}
    />
  );
}

export function MarkedRow({
  theme,
  columns,
  words,
  more,
  moreAt,
  right,
  isMarked = true,
}: WithTheme & {
  readonly columns?: number | undefined;
  /** What is chosen, bold while it is marked. */
  readonly words: Wording;
  /** Quieter, behind it. */
  readonly more?: Wording | undefined;
  /** The column of `more`, the same for all rows of a list; else it stands two columns after the words. */
  readonly moreAt?: number | undefined;
  /** At the right edge. */
  readonly right?: Wording | undefined;
  readonly isMarked?: boolean;
}) {
  const place = usePlace(columns);
  const room = place.room;
  const inked = (given: Wording): Wording => (isMarked ? onPlate(theme, given) : given);
  const pieces: Piece[] = [
    {
      at: 0,
      words: inked(words),
      tone: isMarked ? "plateInk" : "text",
      bold: isMarked ? true : undefined,
    },
  ];
  if (more !== undefined)
    pieces.push({
      at: moreAt ?? wordsWidth(words) + 2,
      words: inked(more),
      tone: isMarked ? "plateInkQuiet" : "muted",
    });
  if (right !== undefined && endingAt(right, room) > wordsWidth(words))
    pieces.push({
      at: endingAt(right, room),
      words: inked(right),
      tone: isMarked ? "plateInkQuiet" : "muted",
    });
  return <ChosenRow theme={theme} columns={columns} pieces={pieces} isMarked={isMarked} />;
}
