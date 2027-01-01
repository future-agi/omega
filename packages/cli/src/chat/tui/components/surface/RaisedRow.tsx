/**
 * The head of a card or a question: a bold title, and quiet words after it or at the right edge. It is the first row of its surface: give
 * it to {@link import("./Surface.js").Surface} as `head`. {@link HEAD_FILL} is the one place that says what a head stands on.
 */
import type { WithTheme } from "../../types.js";
import { rolesOf } from "../../theme.js";
import { OMEGA_STAR } from "./marks.js";
import { usePlace, type Fill } from "./place.js";
import { endingAt, Row, type Piece } from "./Row.js";
import { wordsWidth, type Tone, type Wording } from "./Words.js";

export const HEAD_FILL: Fill = "surface";
/** For whoever counts the rows of a card. */
export const HEAD_ROWS = 1;

export function RaisedRow({
  theme,
  columns,
  title,
  tone = "bright",
  note,
  isNoteBeside = false,
  hasFailed = false,
  asks = false,
}: WithTheme & {
  readonly columns?: number | undefined;
  readonly title: Wording;
  readonly tone?: Tone;
  readonly note?: Wording;
  /** The note stands two columns after the title, not at the right edge. */
  readonly isNoteBeside?: boolean;
  /** The head of what failed: its title is red. */
  readonly hasFailed?: boolean;
  /** It is the person's turn: the star of Omega stands beside the title in amber. */
  readonly asks?: boolean;
}) {
  const place = usePlace(columns);
  const hasSurfaces = rolesOf(theme).hasSurfaces;
  const room = place.room;
  const pieces: Piece[] = [{ at: 0, words: title, tone: hasFailed ? "bad" : tone, bold: true }];
  if (note !== undefined) {
    const at = isNoteBeside ? wordsWidth(title) + 2 : endingAt(note, room);
    // A narrow window keeps the title.
    if (at >= wordsWidth(title) + 2 && at + wordsWidth(note) <= room)
      pieces.push({ at, words: note, tone: "muted" });
  }
  // The narrowest window has no column beside the words: there the title stands alone.
  const hasSign = asks && hasSurfaces && place.pad > 0;
  return (
    <Row
      theme={theme}
      columns={columns}
      fill={HEAD_FILL}
      pieces={pieces}
      {...(hasSign ? { sign: { text: OMEGA_STAR, tone: "waits" } } : {})}
    />
  );
}
