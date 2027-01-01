/**
 * The one form for everything that broke off: what happened, one red word and one sentence; what is safe; the ways on, the first one marked.
 * It stands above the message box in the place of the live row. Only when the person has to do something: while Omega goes on by itself the
 * live row says it, and when one can simply go on two quiet rows do, {@link WaysClosed}. These stand there, too, after Esc.
 */
import { Text } from "ink";
import { cellWidth } from "../../../cell-width.js";
import { isLowWindow, pageColumns } from "../../page.js";
import type { WithTheme } from "../../types.js";
import { commandsWhole, withCommands } from "./commands-in-words.js";
import { foldWords } from "./fold.js";
import { HintRow } from "./HintRow.js";
import { OMEGA_STAR } from "./marks.js";
import { keysOf } from "./keys.js";
import { behindWays, WayRows, type Way } from "./PageCard.js";
import { usePlace } from "./place.js";
import { endingAt, Row, type Piece } from "./Row.js";
import { STEP_COLUMNS } from "./StepRow.js";
import { Surface } from "./Surface.js";
import type { Word, Wording } from "./Words.js";
import { rolesOf } from "../../theme.js";

/** Each only when it is true: `Not sent` nothing left this computer, `No answer` it went out and nothing usable came, `Refused` the service said no, `Stopped` a job broke off, `Cut off` an answer broke off. */
export type TroubleWord =
  | "Not sent"
  | "No answer"
  | "Refused"
  | "Stopped"
  | "Cut off"
  | "Failed"
  | "Not run"
  | "Not saved"
  | "Not opened"
  | "Not started"
  | "Not connected"
  | "Not updated";

interface TroubleSaid extends WithTheme {
  readonly columns?: number | undefined;
  /** The only red words. Undefined where nothing failed and Omega only asks how to go on. */
  readonly word: TroubleWord | undefined;
  /** One sentence without a full stop. */
  readonly what: string;
}

export interface WaysCardProps extends TroubleSaid {
  readonly rows?: number | undefined;
  /** What is safe: whole sentences. */
  readonly safe?: readonly Wording[];
  readonly ways: readonly Way[];
  readonly marked: number;
  /** False while Enter does not count yet: nothing is marked, and the keys are quiet. */
  readonly isReady?: boolean;
  /** At the right of the first row, from the third time on: `tried 3 times`. */
  readonly note?: string | undefined;
  readonly keys?: readonly string[];
}

/** Less room than this the sentence does not leave to the note. */
const FEWEST_BESIDE = 24;

/** The sentence begins in the column of the things, behind a long word two columns after it. */
const sentenceAt = (word: string | undefined): number =>
  word === undefined ? 0 : Math.max(STEP_COLUMNS.thing, cellWidth(word) + 2);

/** A sentence in rows, with what one can type in it blue. */
const inRows = (sentence: Wording, room: number): readonly (readonly Word[])[] =>
  foldWords(typeof sentence === "string" ? withCommands(commandsWhole(sentence)) : sentence, room);

export function WaysCard({ theme, columns, rows, ...card }: WaysCardProps) {
  const isLow = isLowWindow(rows);
  return (
    <Surface theme={theme} columns={columns} isTight={isLow} hasEdges hasKeys hasGap={false}>
      <InsideWays theme={theme} isLow={isLow} {...card} />
    </Surface>
  );
}

function InsideWays({
  theme,
  isLow,
  word,
  what,
  safe = [],
  ways,
  marked,
  isReady = true,
  note,
  keys = keysOf(),
}: Omit<WaysCardProps, "rows" | "columns"> & { readonly isLow: boolean }) {
  const place = usePlace(undefined);
  const cells = place.room;
  const at = sentenceAt(word);
  const beside =
    note === undefined || cells - at - cellWidth(note) - 2 < FEWEST_BESIDE ? undefined : note;
  const sentence = foldWords(
    what,
    Math.max(10, cells - at - (beside === undefined ? 0 : cellWidth(beside) + 2)),
  );
  const kept = safe.flatMap((words) => inRows(words, pageColumns(cells)));
  const hasSign = rolesOf(theme).hasSurfaces;
  return (
    <>
      {sentence.map((words, index) => (
        <Row
          key={index}
          theme={theme}
          {...(hasSign && index === 0
            ? { sign: { text: OMEGA_STAR, tone: "waits" as const, bold: true } }
            : {})}
          pieces={[
            ...(index === 0 && word !== undefined
              ? [{ at: 0, words: word, tone: "bad" as const, bold: true }]
              : []),
            { at, words, tone: "bright", bold: true },
            ...(index === 0 && beside !== undefined
              ? [{ at: endingAt(beside, cells), words: beside, tone: "muted" as const }]
              : []),
          ]}
        />
      ))}
      {kept.length > 0 && !isLow ? <Text> </Text> : null}
      {kept.map((words, index) => (
        <Row key={index} theme={theme} pieces={[{ at: 0, words, tone: "text" }]} />
      ))}
      <WayRows
        theme={theme}
        ways={ways}
        marked={isReady ? marked : undefined}
        moreAt={behindWays(ways)}
        gap={<Text> </Text>}
      />
      <Text> </Text>
      <HintRow theme={theme} hints={keys} isQuiet={!isReady} />
    </>
  );
}

/** After Esc, or where nothing is needed from the person: quiet rows in the chat, in the columns of the steps, without a surface. */
export function WaysClosed({
  theme,
  columns,
  word,
  what,
  more = [],
  down,
  isOver = false,
}: TroubleSaid & {
  /** What is safe, or what one can do; whole sentences below. */
  readonly more?: readonly Wording[];
  /** What the list under Down offers first, in its own words: `send it again, or take another model`. */
  readonly down?: string | undefined;
  /** It is no longer so: the word is not red any more. */
  readonly isOver?: boolean;
}) {
  const place = usePlace(columns);
  const cells = place.room;
  const at = sentenceAt(word);
  const room = Math.min(pageColumns(cells), Math.max(10, cells - at));
  const rows: Piece[][] = foldWords(what, room).map((words, index) => [
    ...(index === 0 && word !== undefined
      ? [
          {
            at: 0,
            words: word,
            tone: isOver ? ("muted" as const) : ("bad" as const),
            bold: !isOver,
          },
        ]
      : []),
    { at, words, tone: isOver ? "muted" : "bright", bold: !isOver },
  ]);
  for (const words of more.flatMap((sentence) => inRows(sentence, room)))
    rows.push([{ at, words, tone: "text" }]);
  if (down !== undefined)
    for (const words of foldWords([{ text: `Down: ${down}`, tone: "dim" }], room))
      rows.push([{ at, words, tone: "dim" }]);
  return rows.map((pieces, index) => (
    <Row key={index} theme={theme} columns={columns} pieces={pieces} />
  ));
}
