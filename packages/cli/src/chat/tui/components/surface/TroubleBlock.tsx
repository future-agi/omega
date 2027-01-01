/**
 * The one form for everything that broke off: what happened (`✗` + one word in red + one sentence), what is safe, and the ways on. The word,
 * its sign and a thin rail are the only red in it. Where no surface can be drawn the same rows stand on the page.
 */
import { Box } from "ink";
import { cellWidth } from "../../../cell-width.js";
import { rolesOf } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { commandsWhole, withCommands } from "./commands-in-words.js";
import { fillOf, InWords, usePlace } from "./place.js";
import { RailCard } from "./RailCard.js";
import { Row } from "./Row.js";
import { STEP_COLUMNS } from "./StepRow.js";
import { toneColour, type Tone } from "./Words.js";
import { foldLine } from "./YouBlock.js";

/** Below this the rows under the head begin at its first word. */
const HANGS_FROM_COLUMNS = 70;
const MARK = "✗ ";

export interface TroubleBlockProps extends WithTheme {
  readonly columns?: number | undefined;
  /** `Not sent`, `Stopped`, `Cut off` …: the only red in the block. */
  readonly word: string;
  readonly what: string;
  /** What is kept, or was not changed. */
  readonly safe?: readonly string[];
  /** What one can do now. */
  readonly ways?: readonly string[];
  /** The keys that help, in one quiet row. */
  readonly keys?: readonly string[];
  /** What else is known, in the words of the service. */
  readonly more?: readonly string[];
}

export function TroubleBlock({
  theme,
  columns,
  word,
  what,
  safe = [],
  ways = [],
  keys = [],
  more = [],
}: TroubleBlockProps) {
  const place = usePlace(columns);
  const roles = rolesOf(theme);
  const hasSurface = fillOf(roles, "failed") !== undefined;
  const room = place.room;
  const headLabel = `${MARK}${word}`;
  const sentenceAt = Math.max(STEP_COLUMNS.thing, cellWidth(headLabel) + 2);
  const bodyAt = place.columns < HANGS_FROM_COLUMNS ? 0 : sentenceAt;
  const head = foldLine(what, Math.max(10, room - sentenceAt));
  const rowsOf = (lines: readonly string[], tone: Tone) =>
    lines
      .flatMap((line) => foldLine(commandsWhole(line), Math.max(10, room - bodyAt)))
      .map((text) => ({ text, tone }));
  const body = [
    ...rowsOf(safe, "text"),
    ...rowsOf(ways, "muted"),
    ...rowsOf(keys.length === 0 ? [] : [keys.join(" · ")], "dim"),
    ...rowsOf(more, "dim"),
  ];
  const innerRows = (
    <>
      {head.map((text, index) => (
        <Row
          key={index}
          theme={theme}
          pieces={[
            { at: 0, words: index === 0 ? headLabel : "", tone: "bad", bold: true },
            { at: sentenceAt, words: text, tone: "bright", bold: true },
          ]}
        />
      ))}
      {body.map(({ text, tone }, index) => (
        <Row
          key={`below ${index}`}
          theme={theme}
          pieces={[{ at: bodyAt, words: withCommands(text), tone }]}
        />
      ))}
    </>
  );

  if (!hasSurface) {
    return (
      <Box flexDirection="column" flexShrink={0} marginLeft={place.left} width={place.width} paddingX={place.pad}>
        <InWords columns={place.columns} on={place.on}>
          {innerRows}
        </InWords>
      </Box>
    );
  }

  return (
    <RailCard theme={theme} columns={columns} fill="failed" rail={toneColour(theme, "bad", "failed")}>
      {innerRows}
    </RailCard>
  );
}
