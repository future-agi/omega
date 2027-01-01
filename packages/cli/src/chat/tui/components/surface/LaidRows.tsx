/**
 * Rows that were laid out as text (team-table.ts), drawn with the parts of the look: each row says what it is (`look`), and here it gets the
 * surface, the marked plate and the colours of its jobs. One row of text is one row of the screen, with and without surfaces, so that a
 * click on a row still hits what stands there. A row that did not change is not drawn again.
 */
import { Text } from "ink";
import { memo } from "react";
import type { WithTheme } from "../../types.js";
import type { Piece as TextPiece, Row as TextRow, Tone as TextTone } from "../../team-cells.js";
import type { RowLook } from "../../team-table.js";
import { rolesOf } from "../../theme.js";
import { CardFrame } from "./CardFrame.js";
import { MarkedRow } from "./MarkedRow.js";
import { AirRow } from "./AirRow.js";
import { OMEGA_STAR } from "./marks.js";
import { usePlace, type Fill } from "./place.js";
import { HEAD_FILL } from "./RaisedRow.js";
import { Row } from "./Row.js";
import { tableLook } from "./TableRow.js";
import { barWords } from "./TrueBar.js";
import { wordsWidth, type Tone, type Word } from "./Words.js";

/** What a word says, as a job of the look. */
const TONES: Readonly<Record<TextTone, Tone>> = {
  title: "bright",
  text: "text",
  soft: "muted",
  need: "waits",
  held: "bad",
  bad: "bad",
  good: "good",
  busy: "text",
  line: "dim",
  rest: "rest",
};

const FILLS: ReadonlyMap<RowLook["kind"], Fill> = new Map<RowLook["kind"], Fill>([
  ["title", HEAD_FILL],
  ["question", HEAD_FILL],
  ["head", HEAD_FILL],
  ["columns", "surface"],
  ["surface", "surface"],
  ["hint", "surface"],
  ["yours", "box"],
]);
/** For the words of such a row that have no job of their own. */
const OWN: ReadonlyMap<RowLook["kind"], Tone> = new Map<RowLook["kind"], Tone>([
  ["title", "bright"],
  ["question", "bright"],
  ["head", "bright"],
  ["columns", tableLook(true).tone],
  ["hint", "dim"],
  ["yours", "bright"],
]);

const wordOf = ({ text, tone, bold }: TextPiece): Word => ({
  text,
  ...(tone === undefined ? {} : { tone: TONES[tone] }),
  ...(bold === undefined ? {} : { bold }),
});

interface LaidRowProps extends WithTheme {
  readonly columns: number;
  readonly row: TextRow;
  readonly look?: RowLook | undefined;
}

const isSame = (a: LaidRowProps, b: LaidRowProps): boolean =>
  a.theme === b.theme &&
  a.columns === b.columns &&
  a.look?.kind === b.look?.kind &&
  a.look?.star === b.look?.star &&
  a.look?.bar?.share === b.look?.bar?.share &&
  a.look?.bar?.cells === b.look?.bar?.cells &&
  a.row.length === b.row.length &&
  a.row.every((piece, index) => {
    const other = b.row[index]!;
    return piece.text === other.text && piece.tone === other.tone && piece.bold === other.bold;
  });

const LaidRow = memo(function LaidRow({ theme, columns, row, look }: LaidRowProps) {
  const kind = look?.kind ?? "surface";
  if (kind === "page") return <Text> </Text>;
  const words = row.map(wordOf);
  if (kind === "marked") {
    // Up to the first word it is what one chooses, the rest is quieter.
    const word = words.findIndex(({ text }) => text.trim() !== "");
    const gap = words.findIndex(
      ({ text }, index) => index > word && text.length > 1 && text.trim() === "",
    );
    const chosen = gap < 0 ? words : words.slice(0, gap);
    const rest = gap < 0 ? [] : words.slice(gap + 1);
    return (
      <MarkedRow
        theme={theme}
        columns={columns}
        words={chosen}
        {...(rest.length === 0 ? {} : { more: rest, moreAt: wordsWidth(words.slice(0, gap + 1)) })}
      />
    );
  }
  if (kind === "marked too") {
    const hasPlate = rolesOf(theme).plate !== undefined;
    return (
      <Row
        theme={theme}
        columns={columns}
        fill={hasPlate ? "plate" : undefined}
        isReversed={!hasPlate}
        pieces={[{ at: 0, words: words.map(({ text }) => ({ text })), tone: "plateInkQuiet" }]}
      />
    );
  }
  const own = OWN.get(kind);
  const bar = look?.bar;
  const star =
    look?.star === undefined ? undefined : look.star === "omega" ? ("accent" as const) : look.star;
  return (
    <Row
      theme={theme}
      columns={columns}
      {...(FILLS.get(kind) === undefined ? {} : { fill: FILLS.get(kind) })}
      {...(star === undefined
        ? {}
        : { sign: { text: OMEGA_STAR, tone: star, bold: true } })}
      pieces={[
        {
          at: 0,
          words:
            bar === undefined
              ? words
              : [...words, "   ", ...barWords({ theme, share: bar.share, cells: bar.cells })],
          ...(own === undefined ? {} : { tone: own }),
          ...(kind === "question" || (kind === "columns" && tableLook(true).bold)
            ? { bold: true }
            : {}),
        },
      ]}
    />
  );
}, isSame);

/** Rows that lie on the surface; a marked one lies on it, too. */
const isOnSurface = (row: TextRow | undefined, look: RowLook | undefined): boolean =>
  row !== undefined && look?.kind !== "page" && look?.kind !== "beside" && look?.kind !== "yours";
/** An empty row of the surface without anything of it above, or below, is its edge: only the half beside the words is drawn. */
function edgeAt(
  rows: readonly TextRow[],
  looks: readonly (RowLook | undefined)[],
  at: number,
): "upper" | "lower" | undefined {
  if (rows[at]!.length > 0 || looks[at] !== undefined) return undefined;
  const [above, below] = [
    isOnSurface(rows[at - 1], looks[at - 1]),
    isOnSurface(rows[at + 1], looks[at + 1]),
  ];
  return above === below ? undefined : above ? "lower" : "upper";
}

/** How many rows the first block has, when it begins and ends with an empty one; a low window has none to give, and no frame. */
function framedRows(rows: readonly TextRow[], looks: readonly (RowLook | undefined)[]): number {
  const page = looks.findIndex((look) => look?.kind === "page");
  const high = page < 0 ? rows.length : page;
  const isEmpty = (at: number): boolean => rows[at]?.length === 0 && looks[at] === undefined;
  return high > 2 && isEmpty(0) && isEmpty(high - 1) ? high : 0;
}

/** `rows` as they were laid out for the words between the edges of a window of `columns`. */
export function LaidRows({
  theme,
  columns,
  rows,
  looks,
  hasKeys = false,
}: WithTheme & {
  readonly columns: number;
  readonly rows: readonly TextRow[];
  readonly looks: readonly (RowLook | undefined)[];
  /** The keys go here: where no surface can be drawn a thin frame stands round the first block, in the place of its empty edge rows. */
  readonly hasKeys?: boolean;
}) {
  const place = usePlace(columns);
  const hasSurfaces = rolesOf(theme).hasSurfaces;
  const framed = hasKeys && !rolesOf(theme).hasSurfaces ? framedRows(rows, looks) : 0;
  if (framed > 0)
    return (
      <>
        <CardFrame theme={theme} columns={columns}>
          <LaidRows
            theme={theme}
            columns={columns}
            rows={rows.slice(1, framed - 1)}
            looks={looks.slice(1, framed - 1)}
          />
        </CardFrame>
        <LaidRows
          theme={theme}
          columns={columns}
          rows={rows.slice(framed)}
          looks={looks.slice(framed)}
        />
      </>
    );
  return (
    <>
      {rows.map((row, index) => {
        const edge = hasSurfaces ? edgeAt(rows, looks, index) : undefined;
        return edge === undefined ? (
          <LaidRow key={index} theme={theme} columns={columns} row={row} look={looks[index]} />
        ) : (
          <AirRow
            key={index}
            theme={theme}
            place={place}
            fill="surface"
            isUpper={edge === "upper"}
          />
        );
      })}
    </>
  );
}
