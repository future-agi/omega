/**
 * Where the person writes: `❯` and their words between two hairlines, open at both sides. It stands on the page itself, with no surface and no
 * name, so nothing frames the words but the lines above and below. The one thing that is useful now stands at the right end of their last
 * row, so the box keeps its height when it begins to say something; only where the words need that room it has a row of its own.
 */
import { Box, Text } from "ink";
import { useSyncExternalStore, type ReactNode } from "react";
import { cellWidth, frameSigns } from "../../../cell-width.js";
import type { LineRow } from "../../drawn-text.js";
import { splitPastePlaceholders } from "../../paste-collapse.js";
import { insideMargins, surfacePad } from "../../page.js";
import { rolesOf, type TuiTheme } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { foldWords } from "./fold.js";
import { PERSON_MARK } from "./marks.js";
import { InWords, usePlace } from "./place.js";
import { SIGN_BEFORE } from "./Row.js";
import {
  asWords,
  mixed,
  toneColour,
  WordRun,
  wordsWidth,
  type Tone,
  type Word,
  type Wording,
} from "./Words.js";

/** Between when a message goes out and its words. */
const BESIDE_WHEN = 3;
/** Between the words and what is said at the right end of their row; the cursor needs one of these cells. */
const NOTE_APART = 3;
/** The rows that the box adds to the words: a hairline above and one below. */
export const WRITE_BOX_EDGES = 2;
const NOT_COPIED: LineRow = { notCopied: true };

/** The cells that `❯` takes from the words, where no column before them is free. */
const markCells = (columns: number): number => (surfacePad(columns) >= SIGN_BEFORE ? 0 : SIGN_BEFORE);

/** The cells that a row of the person's words has in a window of so many columns. The box and whoever breaks the words ask here. */
export const roomToWrite = (columns: number): number =>
  Math.max(1, insideMargins(columns) - markCells(columns));

/** A message that waits: when it goes out, and its words in one line. */
export interface KeptMessage {
  readonly when: string;
  readonly words: string;
}

/** What fits of a row of parts: the last part goes first, a word is never cut in two. */
export function wholeParts(words: string, room: number): string {
  let shown = words;
  while (cellWidth(shown) > room && shown.includes(" · "))
    shown = shown.slice(0, shown.lastIndexOf(" · "));
  return shown;
}

/**
 * A pasted text is one word on a surface of its own. It is as wide as in the text: the brackets become its blanks. `piece` can be a part of
 * it, where the cursor stands on its first cell.
 */
export function pieceWords(piece: string, hasSurface: boolean): string {
  return hasSurface ? piece.replace(/^\[/u, " ").replace(/\]$/u, " ") : piece;
}

/** One line of words with its pieces, for the inside of a `<Text>`. */
export function WithPieces({ theme, words }: WithTheme & { readonly words: string }) {
  const { raised } = rolesOf(theme);
  return (
    <>
      {splitPastePlaceholders(words).map(({ text, isToken }, index) =>
        isToken ? (
          <Text
            key={index}
            bold
            color={toneColour(theme, "bright", "raised")}
            {...(raised === undefined ? {} : { backgroundColor: raised })}
          >
            {pieceWords(text, raised !== undefined)}
          </Text>
        ) : (
          <Text key={index} color={toneColour(theme, "text", undefined)}>
            {text}
          </Text>
        ),
      )}
    </>
  );
}

function Kept({ theme, kept }: WithTheme & { readonly kept: readonly KeptMessage[] }) {
  // One message alone reads as a sentence: `3 messages wait, next: and check the tax file`.
  const beside =
    Math.max(0, ...kept.filter(({ words }) => words !== "").map(({ when }) => cellWidth(when))) +
    (kept[0]!.when.endsWith(":") ? 1 : BESIDE_WHEN);
  return (
    <>
      {kept.map(({ when, words }, index) => (
        <Text key={index} wrap="truncate-end">
          <Text color={toneColour(theme, "muted", undefined)}>
            {when}
            {" ".repeat(words === "" ? 0 : beside - cellWidth(when))}
          </Text>
          <WithPieces theme={theme} words={words} />
        </Text>
      ))}
    </>
  );
}

/** What Omega may do now, as the row below the box says it: `❯` and the hairlines have its colour. */
let liveComposerMode: string | undefined;
const modeListeners = new Set<() => void>();

export function setLiveComposerMode(mode: string | undefined): void {
  if (liveComposerMode === mode) return;
  liveComposerMode = mode;
  for (const listener of modeListeners) listener();
}

function subscribeLiveComposerMode(listener: () => void): () => void {
  modeListeners.add(listener);
  return () => {
    modeListeners.delete(listener);
  };
}

const useLiveComposerMode = (): string | undefined =>
  useSyncExternalStore(subscribeLiveComposerMode, () => liveComposerMode, () => liveComposerMode);

/** The colour of a level: the accent where Omega asks first, amber where it changes nothing, green where it edits by itself, red where it asks nearly nothing. */
export function composerModeTone(mode: string | undefined): Tone {
  switch (mode) {
    case "plan":
    case "read-only":
      return "waits";
    case "auto-edit":
      return "good";
    case "full-access":
      return "bad";
    default:
      return "accent";
  }
}

/** How much of the colour of a level its hairlines have: enough to be seen beside the words, too little to be read before them. */
const TINT = 0.55;

/** The hairlines are quiet; at another level than the usual one they have a breath of its colour. Without colours they are never faint. */
export function hairlineColour(theme: TuiTheme, tone: Tone): string {
  const rest = rolesOf(theme).hasColour ? toneColour(theme, "rest", undefined) : theme.text;
  return tone === "accent" || tone === "rest"
    ? rest
    : mixed(rest, toneColour(theme, tone, undefined), TINT);
}

export interface WriteBoxProps extends WithTheme {
  /** Of the window. */
  readonly columns?: number | undefined;
  /** A window with few rows: no empty row between the messages that wait and the words. */
  readonly isLow?: boolean;
  readonly kept?: readonly KeptMessage[];
  /** False while a list, a page or a question has the keys: then the box has no colour. */
  readonly hasKeys?: boolean;
  /** What has just happened, in place of the note: {@link justDone}. */
  readonly said?: Wording | undefined;
  /** What is useful now. */
  readonly note?: string | undefined;
  readonly noteTone?: Tone;
  /** Behind it. */
  readonly right?: string | undefined;
  /** The cells that the last row of the words takes. */
  readonly lastCells?: number;
  /** The level (`default`, `plan`, `auto-edit`, `full-access`); without it the one that the row below the box shows. */
  readonly mode?: string | undefined;
  /** The rows with the words. */
  readonly children?: ReactNode;
}

/** `Copied 3 lines` at the right end of the box: the first word white, what follows quiet. What did not work begins with a red word. */
export function justDone(sentence: string, hasFailed = false): Wording {
  const word =
    (hasFailed ? /^(?:Not )?\S+/u : /^\S+/u).exec(sentence)?.[0].replace(/[:,.]$/u, "") ?? "";
  return [
    { text: word, tone: hasFailed ? "bad" : "bright", bold: true },
    { text: sentence.slice(word.length), tone: "muted" },
  ];
}

export function WriteBox({
  theme,
  columns,
  isLow = false,
  hasKeys = true,
  kept = [],
  said: done,
  note = "",
  noteTone = "dim",
  right,
  lastCells = 0,
  mode,
  children,
}: WriteBoxProps) {
  const place = usePlace(columns);
  const liveMode = useLiveComposerMode();
  const tone = hasKeys ? composerModeTone(mode ?? liveMode) : "rest";
  const room = roomToWrite(place.columns);
  const words =
    done !== undefined
      ? ""
      : wholeParts(note, right === undefined ? room : room - cellWidth(right) - 2);
  const says: readonly Word[] = [
    ...(done === undefined ? [] : asWords(done)),
    ...(words === "" ? [] : [{ text: words, tone: noteTone }]),
    ...(right === undefined || right === ""
      ? []
      : [
          {
            text: `${words === "" && done === undefined ? "" : "   "}${right}`,
            tone: "dim" as const,
          },
        ]),
  ];
  const cells = wordsWidth(says);
  const isBeside = cells > 0 && lastCells + NOTE_APART + cells <= room;
  const saying = (row: readonly Word[], key?: number) => (
    <Text key={key} wrap="truncate-end">
      <WordRun theme={theme} words={row} on={undefined} />
    </Text>
  );
  const hairline = (
    <Box marginLeft={place.left} width={place.width} flexShrink={0} {...NOT_COPIED}>
      <Text
        wrap="truncate-end"
        color={hairlineColour(theme, tone)}
      >
        {frameSigns("─".repeat(place.width))}
      </Text>
    </Box>
  );
  return (
    // A window that has just become narrower shows this for one picture before it is laid out anew: cut, not wrapped.
    <Box flexDirection="column" width="100%" overflowX="hidden">
      {hairline}
      <Box
        flexDirection="column"
        flexShrink={0}
        marginLeft={place.left + place.pad + markCells(place.columns)}
        width={room}
      >
        <InWords columns={place.columns}>
          {kept.length === 0 ? null : <Kept theme={theme} kept={kept} />}
          {kept.length === 0 || isLow ? null : <Text> </Text>}
          <Box flexDirection="column">
            <Box position="absolute" marginLeft={-SIGN_BEFORE} width={1} {...NOT_COPIED}>
              <Text bold={hasKeys} color={toneColour(theme, tone, undefined)}>
                {PERSON_MARK}
              </Text>
            </Box>
            {children}
            {isBeside ? (
              <Box
                position="absolute"
                width={room}
                height="100%"
                flexDirection="column"
                justifyContent="flex-end"
                alignItems="flex-end"
              >
                <Box width={cells}>{saying(says)}</Box>
              </Box>
            ) : null}
          </Box>
          {isBeside || cells === 0
            ? null
            : cells <= room
              ? saying(says)
              : // Whole, also where it takes two rows for a moment.
                foldWords(says, room).map((row, at) => saying(row, at))}
        </InWords>
      </Box>
      {hairline}
    </Box>
  );
}
