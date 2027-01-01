/**
 * One line of a changed file, the same wherever a change is drawn: its number, its sign, and for a line that comes or goes a
 * band of colour as wide as the place, with the words that are different on a stronger one. Where no fill fits the terminal, the sign,
 * the colour of the text and a line under those words say it.
 */
import { Box, Text } from "ink";
import type { ReactNode } from "react";
import type { DiffLineKind } from "../markdown-format.js";
import { cells, countsInWords } from "../step-words.js";
import { highlightLines, languageOfFile, type SyntaxLine } from "../syntax-highlight.js";
import { rolesOf, textOnCard } from "../theme.js";
import type { WithTheme } from "../types.js";
import { SIGN_GAP, type Span } from "./changed-words.js";
import { codePieces } from "./surface/AnswerParts.js";
import { usePlace } from "./surface/place.js";
import { toneColour, type Tone } from "./surface/Words.js";

/** Stands for the lines between two places of a file. */
export const BETWEEN_PLACES = "⋯";
/** Longer lines are data: nobody reads them by their colours. */
const LONGEST_CODE = 600;

/** The pieces of a line of code, cut where the changed words begin and end. */
function piecesOf(
  code: string,
  file: string | undefined,
  [from, to]: Span,
  syntaxTokens?: SyntaxLine,
): readonly { readonly text: string; readonly tone: Tone; readonly isChanged: boolean }[] {
  const language =
    syntaxTokens !== undefined || file === undefined || code.length > LONGEST_CODE
      ? undefined
      : languageOfFile(file);
  const tokens =
    syntaxTokens !== undefined
      ? syntaxTokens
      : language === undefined
        ? [{ text: code, kind: "plain" as const }]
        : highlightLines([code], language)[0]!;
  let at = 0;
  return codePieces(tokens, syntaxTokens !== undefined || language !== undefined).flatMap(({ text, tone }) => {
    const [start, end] = [at, (at += text.length)];
    const edges = [
      start,
      Math.min(end, Math.max(start, from)),
      Math.min(end, Math.max(start, to)),
      end,
    ];
    return [false, true, false].flatMap((isChanged, part) => {
      const words = code.slice(edges[part], edges[part + 1]);
      return words === "" ? [] : [{ text: words, tone, isChanged }];
    });
  });
}

export function ChangedLine({
  theme,
  kind,
  number = "",
  text,
  width,
  goesOn = false,
  changed,
  isAiry = false,
  isAcross = false,
  isWholeFile = false,
  file,
  syntaxTokens,
  colorDepth,
}: WithTheme & {
  readonly kind: DiffLineKind;
  /** Padded to the widest one; empty where no number is known. */
  readonly number?: string;
  /** With its sign. */
  readonly text: string;
  /** The cells that the band fills. */
  readonly width: number;
  /** The rest of a line that is longer than the place: it has no sign of its own. */
  readonly goesOn?: boolean;
  /** The words in `text` that are different from the line before or after. */
  readonly changed?: Span | undefined;
  /** With {@link SIGN_GAP} behind the sign. */
  readonly isAiry?: boolean;
  /** The band reaches from edge to edge of the surface around, and the words stay in their column. */
  readonly isAcross?: boolean;
  /** All of the file comes or goes, so a band behind each line would say nothing: only the sign has the colour. */
  readonly isWholeFile?: boolean;
  /** The name of the file: with it the words have the colours of its language, where there are surfaces. */
  readonly file?: string | undefined;
  /** Optional pre-highlighted hunk tokens (preserves multi-line comments & template literals across diff lines). */
  readonly syntaxTokens?: SyntaxLine | undefined;
  /** Terminal color depth; background tints are suppressed below 256 colors (ANSI-16 foreground-only). */
  readonly colorDepth?: number | undefined;
}) {
  const place = usePlace(undefined);
  const roles = rolesOf(theme);
  const gutter = number === "" ? "" : `${number} `;
  if (kind === "hunk")
    return (
      <Text wrap="truncate-end" color={theme.dim}>
        {`${" ".repeat(cells(gutter))}${text}`}
      </Text>
    );
  // On a card the rest of a long line begins where its text began: behind the number, the sign and the gap.
  const gap = isAiry ? " ".repeat((gutter === "" ? 0 : SIGN_GAP) + (goesOn ? 1 : 0)) : "";
  const signCells = gap === "" || goesOn ? 0 : 1;
  const code =
    roles.hasSurfaces && (kind === "add" || kind === "del" || kind === "context")
      ? file
      : undefined;
  if (kind !== "add" && kind !== "del") {
    const words = text.slice(signCells);
    return (
      <Text
        wrap="truncate-end"
        color={code === undefined ? theme.muted : roles.text}
        bold={kind === "file"}
      >
        <Text color={theme.dim}>{gutter}</Text>
        {`${text.slice(0, signCells)}${gap}` || (words === "" ? " " : "")}
        {code === undefined || words === ""
          ? words
          : piecesOf(words, code, [words.length, words.length], syntaxTokens).map((piece, at) => (
              <Text key={at} color={toneColour(theme, piece.tone, "surface")}>
                {piece.text}
              </Text>
            ))}
      </Text>
    );
  }
  const isAdded = kind === "add";
  const rawFill = isAdded ? roles.added : roles.removed;
  // Gate diff background fills on truecolor/256 depth so saturated ANSI-16 backgrounds never obliterate syntax tokens.
  const fill = colorDepth !== undefined && colorDepth < 256 ? undefined : rawFill;
  const band = isWholeFile ? undefined : fill;
  const words = isAdded ? roles.addedWords : roles.removedWords;
  const color = isAdded ? theme.success : theme.danger;
  // Where no fill fits the terminal, the colour of the text goes on saying it.
  const ink = fill === undefined ? color : textOnCard(theme);
  const sign = goesOn ? "" : text.slice(0, 1);
  const line = text.slice(sign.length);
  const span: Span =
    changed === undefined
      ? [line.length, line.length]
      : [Math.max(0, changed[0] - sign.length), Math.max(0, changed[1] - sign.length)];
  // Among the 256 fixed colours the ground of the changed words is only a grey: there they are bold, and their colour is one.
  const isOnTint = words?.startsWith("#") === true;
  // Said again at each word: a text inside a text takes the fill of the box around both.
  const on = band === undefined ? {} : { backgroundColor: band };
  const drawn = (
    <>
      <Text color={band === undefined ? theme.dim : color} {...on}>
        {gutter}
      </Text>
      <Text color={color} bold {...on}>
        {`${sign}${gap}`}
      </Text>
      {piecesOf(line, code, span, syntaxTokens).map((piece, at) => {
        const own = piece.tone === "text" ? ink : toneColour(theme, piece.tone, "surface");
        if (!piece.isChanged)
          return (
            <Text key={at} color={own} {...on}>
              {piece.text}
            </Text>
          );
        return (
          <Text
            key={at}
            color={words === undefined || isOnTint ? own : roles.bright}
            bold={!isOnTint}
            {...(words === undefined ? { underline: true } : { backgroundColor: words })}
          >
            {piece.text}
          </Text>
        );
      })}
    </>
  );
  const used = cells(gutter + text) + gap.length;
  const filled = (before: number, after: number): ReactNode => (
    <Text wrap="truncate-end" {...on}>
      {" ".repeat(before)}
      {drawn}
      {" ".repeat(Math.max(0, after))}
    </Text>
  );
  if (band === undefined) return filled(0, 0);
  if (!isAcross) return filled(0, width - used);
  return (
    <Box marginLeft={place.left} width={place.width} flexShrink={0}>
      {filled(place.pad, place.width - place.pad - used)}
    </Box>
  );
}

/** `+3 −1` in the colours of lines that come and go. */
export function Counts({
  theme,
  added,
  removed,
}: WithTheme & { readonly added: number; readonly removed: number }) {
  return countsInWords(added, removed)
    .split(" ")
    .map((part, index) => (
      <Text key={part} color={part.startsWith("+") ? theme.success : theme.danger}>
        {index === 0 ? part : ` ${part}`}
      </Text>
    ));
}

/** `3 lines added, 2 removed`, or `+3 −2` where there is little room. */
export const countsSaid = (
  added: number,
  removed: number,
  isShort = false,
): readonly { readonly text: string; readonly tone?: "good" | "bad" }[] => {
  const some = (count: number, word: string): string =>
    `${count.toLocaleString("en-US")} ${count === 1 ? "line" : "lines"} ${word}`;
  if (isShort)
    return [
      { text: `+${added.toLocaleString("en-US")}`, tone: "good" },
      { text: " " },
      { text: `−${removed.toLocaleString("en-US")}`, tone: "bad" },
    ];
  if (added === 0) return [{ text: some(removed, "removed"), tone: "bad" }];
  if (removed === 0) return [{ text: some(added, "added"), tone: "good" }];
  return [
    { text: some(added, "added"), tone: "good" },
    { text: ", " },
    { text: `${removed.toLocaleString("en-US")} removed`, tone: "bad" },
  ];
};

/** What stands over the lines of one file: `src/cart.js  +2 −1`. */
export function ChangedHead({
  theme,
  name,
  added,
  removed,
}: WithTheme & {
  readonly name: string;
  /** Left out where not every line of the change is known. */
  readonly added?: number;
  readonly removed?: number;
}) {
  return (
    <Text wrap="truncate-end" bold color={textOnCard(theme)}>
      {name}
      {added === undefined ? null : (
        <Text color={theme.success}>{`  +${added.toLocaleString("en-US")}`}</Text>
      )}
      {removed === undefined ? null : (
        <Text color={theme.danger}>{` −${removed.toLocaleString("en-US")}`}</Text>
      )}
    </Text>
  );
}
