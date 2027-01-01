/**
 * The parts of an answer: a block of code on a recessed surface, a line of a change, a row of a table with links in its cells, and code
 * inside a sentence.
 */
import { Box, Text } from "ink";
import { createContext, useContext, type ReactNode } from "react";
import { cellWidth, cutToCells } from "../../../cell-width.js";
import type { LineRow } from "../../drawn-text.js";
import { rolesOf } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { fillOf, InWords, usePlace, type Fill } from "./place.js";
import { RailCard } from "./RailCard.js";
import type { SyntaxKind, SyntaxToken } from "../../syntax-highlight.js";
import { tableLook } from "./TableRow.js";
import { mixed, toneColour, type Tone } from "./Words.js";

/** The jobs of the words in an answer. A look that wants another one changes it here. */
export const ANSWER_TONES = {
  heading: "bright",
  /** The number or the sign before an entry of a list. */
  number: "accent",
  done: "good",
  /** A file or a page: a click opens it. */
  opens: "omega",
  quote: "muted",
} as const satisfies Readonly<Record<string, Tone>>;

/** The colours of code: the words of the language, what is called, words in quotes, numbers; remarks and signs are quiet. */
export const CODE_TONES: Readonly<Record<SyntaxKind, Tone>> = {
  plain: "text",
  keyword: "keyword",
  number: "number",
  function: "call",
  type: "type",
  builtin: "call",
  string: "quoted",
  comment: "punctuation",
  diffAdd: "good",
  diffDel: "bad",
  diffMeta: "muted",
};

/** Brackets, commas and other signs, with the blanks behind them. */
const SIGNS = /[{}()[\];,.:?=+\-*/<>!&|][{}()[\];,.:?=+\-*/<>!&|\s]*/gu;

/** A line of code in pieces of one tone each: the signs between its words are quiet. Words of no known language are only words. */
export const codePieces = (
  tokens: readonly SyntaxToken[],
  isKnown: boolean,
): readonly { readonly text: string; readonly tone: Tone }[] =>
  tokens.flatMap(({ text, kind }) => {
    if (kind !== "plain" || !isKnown) return [{ text, tone: CODE_TONES[kind] }];
    const pieces: { text: string; tone: Tone }[] = [];
    let at = 0;
    for (const { 0: sign, index } of text.matchAll(SIGNS)) {
      if (index > at) pieces.push({ text: text.slice(at, index), tone: "text" });
      pieces.push({ text: sign, tone: "punctuation" });
      at = index + sign.length;
    }
    if (at < text.length) pieces.push({ text: text.slice(at), tone: "text" });
    return pieces;
  });

const LABEL: LineRow = { notCopied: true };
/** The rows of a {@link CodeCard} above its lines when it says what they are. Counted by live-viewport.ts. */
export const CODE_NAME_ROWS = 1;

/** How much of the accent the rail has: it says where code stands, and is no sign to be read. */
const RAIL_TINT = 0.45;

/** Where a click reaches the chat itself: only there `[Copy]` stands over code. */
export const CopiesOnClick = createContext(false);
/** Behind it stands the code, letter for letter. It is an address inside the chat: no terminal sees it. */
export const COPY_CODE = "omega://copy/";
const COPY = "[Copy]";

/**
 * The lines of a block of code on a surface with half a row of air above and below, as all surfaces have, and a thin rail at its left. The
 * row above them says what they are, the file or the language, and copies them with a click. No line is drawn round it.
 */
export function CodeCard({
  theme,
  file,
  label,
  source,
  isTight,
  children,
}: WithTheme & {
  readonly file: string | undefined;
  /** What language it is, behind the file or alone. */
  readonly label?: string | undefined;
  /** What `[Copy]` copies. */
  readonly source?: string | undefined;
  /** No surface can be drawn: only the lines, below the name of the file. */
  readonly isTight: boolean;
  readonly children: ReactNode;
}) {
  const place = usePlace(undefined);
  const copies = useContext(CopiesOnClick);
  const ground = isTight ? undefined : fillOf(rolesOf(theme), "surface");

  if (ground === undefined) {
    return (
      <Box flexDirection="column" flexShrink={0} marginLeft={place.left} width={place.width} paddingX={place.pad}>
        <InWords columns={place.columns} on={place.on}>
          {file === undefined ? null : (
            <Text bold color={toneColour(theme, "bright", place.on)} wrap="truncate-end">
              {file}
            </Text>
          )}
          {children}
        </InWords>
      </Box>
    );
  }

  const named = file === undefined ? "" : cutToCells(file, place.room);
  const language =
    label === undefined ? "" : cutToCells(named === "" ? label : ` · ${label}`, place.room - cellWidth(named));
  const free = place.room - cellWidth(named) - cellWidth(language);
  const opens = copies && source !== undefined && free >= COPY.length + 2 ? `${COPY_CODE}${source}` : undefined;
  const rail = mixed(toneColour(theme, "rest", undefined), toneColour(theme, "accent", undefined), RAIL_TINT);
  return (
    <RailCard theme={theme} fill="surface" rail={rail}>
      {named === "" && language === "" ? null : (
        <Box width={place.room} flexShrink={0} justifyContent="space-between" {...LABEL}>
          <Text wrap="truncate-end">
            <Text color={toneColour(theme, "bright", "surface")}>{named}</Text>
            <Text color={toneColour(theme, "muted", "surface")}>{language}</Text>
          </Text>
          {opens === undefined ? null : (
            <Box flexShrink={0} width={COPY.length} {...({ opens } satisfies LineRow)}>
              <Text color={toneColour(theme, "muted", "surface")}>{COPY}</Text>
            </Box>
          )}
        </Box>
      )}
      {children}
    </RailCard>
  );
}

/** A row from edge to edge inside a code/diff surface that holds styled diff lines. */
export function FilledRow({
  theme,
  fill,
  children,
}: WithTheme & { readonly fill: Fill; readonly children: ReactNode }) {
  const { left, width, pad } = usePlace(undefined);
  const colour = fillOf(rolesOf(theme), fill);
  const hasRail = pad >= 2 && rolesOf(theme).hasSurfaces;
  return (
    <Box
      flexShrink={0}
      marginLeft={hasRail ? left + 1 : left}
      width={hasRail ? Math.max(1, width - 1) : width}
      paddingLeft={hasRail ? pad - 1 : pad}
      paddingRight={pad}
      {...(colour === undefined ? {} : { backgroundColor: colour })}
    >
      {children}
    </Box>
  );
}

/**
 * One row of a line that takes more of them. Where the line goes on, the layout says it with the blanks that the break left out, and it says
 * how far the rest is set in: so marked text is copied as one line (drawn-text.ts).
 */
export function RowOfLine({
  setIn,
  goesOnWith,
  children,
}: {
  readonly setIn: number;
  readonly goesOnWith?: string;
  readonly children: ReactNode;
}) {
  const said: LineRow = { setIn, ...(goesOnWith === undefined ? {} : { goesOnWith }) };
  return (
    <Box paddingLeft={setIn} {...said}>
      {children}
    </Box>
  );
}

/** A row of a table whose cells are drawn already: {@link TableRow} for cells with links and marks in them. `cells`: of the whole table. */
export function DrawnTableRow({
  theme,
  isHead,
  cells,
  children,
}: WithTheme & { readonly isHead: boolean; readonly cells: number; readonly children: ReactNode }) {
  const { left, pad } = usePlace(undefined);
  const colour = fillOf(rolesOf(theme), tableLook(isHead).fill);
  return (
    <Box
      flexShrink={0}
      marginLeft={left + pad}
      width={cells}
      {...(colour === undefined ? {} : { backgroundColor: colour })}
    >
      {children}
    </Box>
  );
}

/** How words are marked in an answer. */
export interface Marks {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strikethrough?: boolean;
}

/**
 * The words of a text one by one, each with the blank behind it. Whatever has a colour or an address inside a sentence is drawn like this:
 * Ink breaks the rows between them, and neither a colour, a mark nor an address goes on over such a break.
 */
export const oneByOne = (text: string): readonly string[] => text.match(/\S+\s*|\s+/gu) ?? [text];

/**
 * Inline code span inside a sentence: subtle tinted pill background (`raised` / `surface`) with crisp
 * accent-bright text so inline code stands out unmistakably from prose and links without changing cell width.
 */
export function CodeWord({
  theme,
  on,
  marks,
  children,
}: WithTheme & {
  readonly on: Fill | undefined;
  readonly marks?: Marks | undefined;
  readonly children: string;
}) {
  const roles = rolesOf(theme);
  if (!roles.hasColour) return <Text bold>{children}</Text>;
  const pillFill: Fill | undefined = roles.hasSurfaces ? (roles.raised !== undefined ? "raised" : "surface") : on;
  const pillBg = roles.hasSurfaces ? (roles.raised ?? roles.surface) : undefined;
  const color = toneColour(theme, roles.hasSurfaces ? "ice" : "omega", pillFill);
  return (
    <>
      {oneByOne(children).map((word, index) => (
        <Text
          key={index}
          color={color}
          {...(pillBg === undefined ? {} : { backgroundColor: pillBg })}
          {...marks}
        >
          {word}
        </Text>
      ))}
    </>
  );
}
