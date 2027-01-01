/**
 * What the person said: one soft band from edge to edge of the page with `❯` before its first word, and nothing else. No name, no margin of
 * its own, no empty rows inside: the empty row above and below it is the page. Bright is what they wrote first; what follows after an empty
 * line, mostly something pasted, is a step quieter. Where no surface can be drawn the words are bold: nothing that Omega writes can begin
 * with `❯`.
 */
import { Box, Text } from "ink";
import { memo } from "react";
import { cellWidth, headOf } from "../../../cell-width.js";
import { bidiVisualText } from "../../bidi.js";
import type { LineRow } from "../../drawn-text.js";
import { rolesOf } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { PERSON_MARK, personTone } from "./marks.js";
import { fillOf, usePlace, type Fill } from "./place.js";
import { endingAt, Row, SIGN_BEFORE, type Piece } from "./Row.js";
import { toneColour, wordsWidth, type Wording } from "./Words.js";

const NOT_COPIED: LineRow = { notCopied: true };
/** Pastes longer than this many lines collapse to a `[Paste #1 · N lines]` chip in the transcript. */
export const YOU_PASTE_COLLAPSE_LINES = 8;

/** Collapse a large pasted block (>8 lines) into a compact `[Paste #1 · N lines]` chip so it never floods the viewport. */
export function collapsedUserPaste(
  first: string,
  more: string | undefined,
): { readonly first: string; readonly more: string | undefined; readonly pasteChip: string | undefined } {
  if (more !== undefined) {
    const pastedLines = more.replace(/^\n+/u, "").split("\n");
    if (pastedLines.length > YOU_PASTE_COLLAPSE_LINES) {
      return {
        first,
        more: undefined,
        pasteChip: `[Paste #1 · ${pastedLines.length.toLocaleString("en-US")} lines]`,
      };
    }
    return { first, more, pasteChip: undefined };
  }
  const lines = first.split("\n");
  if (lines.length > YOU_PASTE_COLLAPSE_LINES) {
    return {
      first: lines.slice(0, 2).join("\n"),
      more: undefined,
      pasteChip: `[Paste #1 · ${lines.length.toLocaleString("en-US")} lines]`,
    };
  }
  return { first, more, pasteChip: undefined };
}

/** One line as it was written, its blanks kept. A line that is too long goes on in the next row at a word boundary, as far in as it began. */
export function foldLine(line: string, room: number): readonly string[] {
  const width = Math.max(1, room);
  const rows: string[] = [];
  const blanks = Math.min(line.length - line.trimStart().length, Math.floor(width / 2));
  let rest = line;
  while (cellWidth(rest) > width) {
    const head = headOf(rest, width);
    const isBetweenWords = rest[head.length] === " ";
    const at = isBetweenWords ? head.length : head.lastIndexOf(" ");
    const cut = at > blanks ? at : Math.max(1, head.length);
    rows.push(rest.slice(0, cut));
    rest = " ".repeat(blanks) + rest.slice(cut).trimStart();
  }
  return [...rows, rest];
}

/** What they wrote first, and what follows after the first empty line. */
export function firstPart(text: string): readonly [string, string | undefined] {
  const lines = text.split("\n");
  const begins = lines.findIndex((line) => line.trim() !== "");
  const ends = lines.findIndex((line, index) => index > begins && line.trim() === "");
  return begins < 0 || ends < 0
    ? [text, undefined]
    : [lines.slice(0, ends).join("\n"), lines.slice(ends).join("\n")];
}

const fold = (text: string, room: number): string =>
  text
    .split("\n")
    .flatMap((line) => foldLine(line.replaceAll("\t", "    ").trimEnd(), room))
    .join("\n");

/**
 * The person's message as one row, `❯` and its first words: the one that stays at the top while one scrolls. `right`: at the right edge, or,
 * `isRightBeside`, two columns after the words; it goes when there is no room.
 */
export function YouRow({
  theme,
  columns,
  fill = "youBand",
  words,
  right,
  isRightBeside = false,
}: WithTheme & {
  readonly columns?: number | undefined;
  readonly fill?: Fill;
  readonly words: Wording;
  readonly right?: Wording | undefined;
  readonly isRightBeside?: boolean;
}) {
  const { room, pad } = usePlace(columns);
  const mark = { text: PERSON_MARK, tone: personTone(theme), bold: true } as const;
  // The narrowest window has no column before the words: there the mark takes its own.
  const isInline = pad < SIGN_BEFORE;
  const at = isInline ? SIGN_BEFORE : 0;
  const pieces: Piece[] = [
    ...(isInline ? [{ at: 0, words: [mark] }] : []),
    { at, words, tone: "bright" },
  ];
  const cells = right === undefined ? 0 : wordsWidth(right);
  if (right !== undefined && at + 12 + cells <= room)
    pieces.push({
      at: isRightBeside
        ? Math.min(at + wordsWidth(words) + 2, room - cells)
        : endingAt(right, room),
      words: right,
      tone: "dim",
    });
  return (
    <Row
      theme={theme}
      columns={columns}
      fill={fill}
      {...(isInline ? {} : { sign: mark })}
      pieces={pieces}
    />
  );
}

export interface YouBlockProps extends WithTheme {
  readonly columns?: number | undefined;
  readonly text: string;
  /** Not shown: nobody needs a time beside every message. Older callers still give it. */
  readonly time?: string | undefined;
  /** Its first moment, or the moment one was brought to it: a little lighter. */
  readonly isNew?: boolean;
  /** For a chat that is read aloud: who speaks is a word of the sentence there, for a sign is not heard. */
  readonly saysWho?: boolean;
  /** Quiet inline status right beside or below the words while waiting, steering, or returned to the box. */
  readonly note?: string | undefined;
}

export const YouBlock = memo(function YouBlock({
  theme,
  columns,
  text,
  isNew = false,
  saysWho = false,
  note,
}: YouBlockProps) {
  const place = usePlace(columns);
  const roles = rolesOf(theme);
  const fill = isNew ? "youLanding" : "youBand";
  const colour = fillOf(roles, fill);
  const hasBand = colour !== undefined;
  const on = hasBand ? fill : undefined;
  // The mark stands in the free columns before the words; where there are none it takes two of its own.
  const markCells = saysWho || place.pad >= SIGN_BEFORE ? 0 : SIGN_BEFORE;
  const room = Math.max(1, place.room - markCells);
  const [rawFirst, rawMore] = firstPart(bidiVisualText(saysWho ? `You: ${text}` : text));
  const { first, more, pasteChip } = collapsedUserPaste(rawFirst, rawMore);
  const foldedFirst = fold(first, room) || " ";
  const foldedMore = more === undefined ? undefined : fold(more, room);
  const isNoteBeside =
    note !== undefined &&
    more === undefined &&
    pasteChip === undefined &&
    !foldedFirst.includes("\n") &&
    cellWidth(foldedFirst) + 2 + cellWidth(note) <= room;
  const chipFill = hasBand ? fillOf(roles, "raised") : undefined;
  const words = (
    <Box flexDirection="column" width={room} flexShrink={0}>
      <Box width={room} flexShrink={0}>
        <Text bold={!hasBand} color={toneColour(theme, "bright", on)}>
          {foldedFirst}
        </Text>
        {isNoteBeside ? (
          <Box flexShrink={0} paddingLeft={2}>
            <Text color={toneColour(theme, "muted", on)}>{note}</Text>
          </Box>
        ) : null}
      </Box>
      {pasteChip === undefined ? null : (
        <Text
          color={toneColour(theme, "muted", chipFill === undefined ? on : "raised")}
          {...(chipFill === undefined ? {} : { backgroundColor: chipFill })}
        >
          {pasteChip}
        </Text>
      )}
      {foldedMore === undefined ? null : (
        <Text color={toneColour(theme, "text", on)}>{foldedMore}</Text>
      )}
      {note !== undefined && !isNoteBeside ? (
        <Text color={toneColour(theme, "muted", on)}>{note}</Text>
      ) : null}
    </Box>
  );
  // Nobody wants a sign or a surface read aloud.
  if (saysWho && !hasBand) return <Box marginLeft={place.left + place.pad}>{words}</Box>;
  return (
    <Box
      flexShrink={0}
      marginLeft={place.left}
      width={place.width}
      paddingLeft={place.pad + markCells}
      paddingRight={place.pad}
      {...(colour === undefined ? {} : { backgroundColor: colour })}
    >
      {saysWho ? null : (
        // Beside the words and none of them: only the words are copied.
        <Box position="absolute" marginLeft={-SIGN_BEFORE} width={1} {...NOT_COPIED}>
          <Text bold color={toneColour(theme, personTone(theme), on)}>
            {PERSON_MARK}
          </Text>
        </Box>
      )}
      {words}
    </Box>
  );
});
