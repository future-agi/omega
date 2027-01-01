import { Box, Text, Transform, useStdout } from "ink";
import { cellWidth, frameSigns, widthMayVary } from "../../cell-width.js";
import { Fragment, memo, type ReactNode } from "react";
import type { WithTheme } from "../types.js";
import { answerColumns, codeWithoutMark, marginOf, windowAround, withoutLooseSpace, withoutMark } from "../page.js";
import { BOX_DRAWING_RE, codeBlockGaps, codeHang, codeLanguageLabel, codeLinesWrap, codeFile, codeWithoutTabs, diffHeaderPath, fenceBareJson, isDiffFence, isMatchingFenceClose, isThematicBreak, layTable, numberedDiff, osc8Link, parseFenceOpen, parseListItem, parseQuote, parseTableAt, resolveLinkReferences, sanitizeLinkUrl, SET_IN, splitPictures, stripFenceIndent, unwrapMarkdownFence, withEvenGaps, type DiffLineKind, type LaidRow } from "../markdown-format.js";
import { expandTabs } from "../tab-expand.js";
import { linkCheck, matchesOf } from "../../../forward-match.js";
import { guessLanguage, highlightLines, languageOfFile, type LanguageId, type SyntaxToken } from "../syntax-highlight.js";
import { renderMermaidDiagram } from "../mermaid-render.js";
import { changedWords, type Span } from "./changed-words.js";
import { splitInlineMath, parseBlockMathAt, hasInlineMath } from "../math-format.js";
import { bidiLtrText, bidiVisualText } from "../bidi.js";
import { INLINE_MARKS_AND_LINKS, MARK_BEGINS } from "../inline-marks.js";
import { foldCode } from "../live-viewport.js";
import { rolesOf } from "../theme.js";
import { fileOfAddress, isGone, webAddress, withFiles, type FindFile } from "../answer-files.js"; import { pictureRow } from "../picture-row.js"; import { InlineMarkdownPicture } from "./Picture.js";
import { ANSWER_TONES, CodeCard, codePieces, CodeWord, DrawnTableRow, FilledRow, type Marks, oneByOne, RowOfLine } from "./surface/AnswerParts.js";
import { fillOf, InWords, usePlace, type Fill } from "./surface/place.js";
import { Kept, type KeptTokens } from "./markdown-kept.js";
import { tableLook } from "./surface/TableRow.js";
import { toneColour, type Tone } from "./surface/Words.js";

export interface MarkdownProps extends WithTheme {
  /** Markdown source. Rendered pragmatically: headings, bold/italic/code, fenced blocks, lists, quotes. */
  readonly text: string;
  /** Columns of the words, between the margins; defaults to the live stdout columns. */
  readonly columns?: number;
  /** Looks up the files that the text names (answer-files.ts). */
  readonly files?: FindFile | undefined;
  /**
   * The terminal scrolls and marks. A block of code with a line that is too long for its surface then stands alone from the first column on,
   * each line in one piece, so that it is copied as one line. Only for what is printed once: a row that the terminal breaks cannot be drawn
   * again in place.
   */
  readonly wholeCode?: boolean;
}

/** What every piece of a line needs: the look, the files that open, and what the line stands on. */
interface Ink extends WithTheme {
  readonly files: FindFile | undefined;
  readonly on: Fill | undefined;
  /** Of the words that say no other one; without it they have the colour of the text around them. */
  readonly tone?: Tone;
  /** Bold, italic or struck: said at each word. */
  readonly marks?: Marks;
}

/**
 * The lines of an answer without the mark of the person's words. In code it goes only where it can begin a row (page.ts).
 */
function unmarkedLines(lines: readonly string[]): readonly string[] {
  if (!lines.some((line) => withoutMark(line) !== line)) return lines;
  let open: ReturnType<typeof parseFenceOpen> = null;
  return lines.map((line) => {
    if (open === null) {
      open = parseFenceOpen(line);
      return withoutMark(line);
    }
    if (isMatchingFenceClose(line, open)) open = null;
    return codeWithoutMark(line);
  });
}

/**
 * W2-14: a whole-message ```md wrapper renders as markdown, not one giant code block.
 * Tabs are expanded up front (Ink measures a raw tab as 0 cells); reference-style links become inline ones.
 */
const keptLines = new Kept((text) => unmarkedLines(withEvenGaps(resolveLinkReferences(expandTabs(unwrapMarkdownFence(fenceBareJson(text))).split("\n")))));
/** The code of each fenced block as the model wrote it, tabs and all, in the order in which the blocks stand: `[Copy]` copies this. */
const keptCode = new Kept((text) => {
  const lines = unwrapMarkdownFence(fenceBareJson(text)).split("\n");
  const blocks: (readonly string[])[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const open = parseFenceOpen(lines[at]!);
    if (open === null) continue;
    const from = at + 1;
    at = from;
    while (at < lines.length && !isMatchingFenceClose(lines[at]!, open)) at += 1;
    blocks.push(lines.slice(from, at).map((line) => stripFenceIndent(line, open.indent)));
  }
  return blocks;
});
/** What a block on the screen copies: the code as it was written where that is this very block, else what one sees. */
const sourceOf = (shown: readonly string[], written: readonly string[] | undefined): string =>
  (written !== undefined &&
  written.length === shown.length &&
  written.every((line, at) => codeWithoutMark(expandTabs(line)) === shown[at])
    ? written
    : shown
  ).join("\n");
const keptTokens = new Kept<KeptTokens>((code, language) => highlightLines(code.split("\n"), language as LanguageId));

/** What a click opens is blue, and nothing else in a sentence is. Without colours it is underlined. */
function Opens({ ink, href, children }: { readonly ink: Ink; readonly href?: string | undefined; readonly children: string }) {
  return (
    <>
      {oneByOne(children).map((word, k) => (
        <Text key={k} color={toneColour(ink.theme, ANSWER_TONES.opens, ink.on)} underline={!rolesOf(ink.theme).hasColour} {...ink.marks}>
          {href === undefined ? word : osc8Link(word, href)}
        </Text>
      ))}
    </>
  );
}

/** Words that open nothing, in the tone of their sentence. */
function plainWords({ theme, on, tone, marks }: Ink, text: string): ReactNode {
  const colour = tone === undefined ? "" : toneColour(theme, tone, on);
  if (colour === "" && marks === undefined) return text;
  return oneByOne(text).map((word, k) => <Text key={k} {...(colour === "" ? {} : { color: colour })} {...marks}>{word}</Text>);
}

/** Words of a line; a file among them that is there opens with a click. */
function words(ink: Ink, text: string): ReactNode {
  const parts = withFiles(text, ink.files);
  if (parts.length === 1 && parts[0]!.href === undefined) return plainWords(ink, bidiVisualText(text));
  return parts.map((part, k) => part.href === undefined
    ? <Fragment key={k}>{plainWords(ink, bidiVisualText(part.text))}</Fragment>
    : <Opens key={k} ink={ink} href={part.href}>{bidiLtrText(part.text)}</Opens>);
}

// Inline tokens, in priority order. Alternation is leftmost-first, so longer
// markers (`**`) must precede their shorter prefixes (`*`). Each alternative
// owns one capture group; the renderer dispatches on which group matched.
//   1/2 link  [text](url)
//   3  code   `code`
//   4  bold   **bold**
//   5  italic *italic*
//   6  struck ~~gone~~
const INLINE_RE = INLINE_MARKS_AND_LINKS;

/** Whether the marker at a place can begin a match: a bracket only when it opens a link. */
function inlineCheck(text: string): (start: number) => boolean {
  const link = linkCheck(text);
  return (start) => text[start] !== "[" || link(start);
}

/** Bold, italic or struck words; code in them, as in **`/cost`**, is drawn as code. */
function emphasized(ink: Ink, text: string): ReactNode {
  if (!text.includes("`")) return words(ink, text);
  return text.split(/`([^`]+)`/u).map((part, k) => k % 2 === 1
    ? <Fragment key={k}>{codeWord(ink, part)}</Fragment>
    : <Fragment key={k}>{words(ink, part)}</Fragment>);
}

/** Code in a line. When it is the name of a file, blanks and all, the whole of it is the link. */
function codeWord(ink: Ink, text: string): ReactNode {
  const web = ink.files === undefined ? undefined : webAddress(text);
  const found = web?.text === text ? undefined : ink.files?.(text);
  const href = web?.text === text ? web.href : found?.href;
  const shown = found?.href !== undefined && found.shown !== undefined ? found.shown : text;
  return href === undefined ? <CodeWord theme={ink.theme} on={ink.on} marks={ink.marks}>{bidiLtrText(text)}</CodeWord> : <Opens ink={ink} href={href}>{bidiLtrText(shown)}</Opens>;
}

/** Parse one line of inline markdown into styled <Text> fragments (link/bold/italic/struck/code). */
function renderInline(ink: Ink, text: string): ReactNode {
  const { files } = ink;
  const parts: ReactNode[] = [];
  let last = 0;

  for (const m of matchesOf(text, INLINE_RE, MARK_BEGINS, inlineCheck)) {
    const i = m.index ?? 0;
    if (i > last) parts.push(<Fragment key={parts.length}>{words(ink, text.slice(last, i))}</Fragment>);

    const file = m[2] === undefined ? undefined : fileOfAddress(m[2]);
    if (file !== undefined) {
      // A file on this computer: its name stands there, not the label, which can say anything. It is a link when it is there.
      const found = files?.(file);
      const shown = bidiLtrText(found === undefined ? file : found.href === undefined ? found.full : (found.shown ?? file));
      parts.push(found === undefined ? <Fragment key={parts.length}>{plainWords(ink, shown)}</Fragment> : <Opens key={parts.length} ink={ink} href={found.href}>{shown}</Opens>);
    } else if (m[1] !== undefined && m[2] !== undefined) {
      // http/https labels carry an OSC-8 hyperlink (clickable in supporting terminals; the sequence is zero-width elsewhere). The bare
      // URL stays as a quiet suffix when it isn't already the label, so non-supporting terminals lose nothing.
      const [label, url] = [m[1], m[2]];
      parts.push(<Opens key={parts.length} ink={ink} href={sanitizeLinkUrl(url) ?? undefined}>{bidiVisualText(label)}</Opens>);
      if (url !== label) parts.push(<Fragment key={parts.length}>{plainWords({ ...ink, tone: "muted" }, ` (${url})`)}</Fragment>);
    } else if (m[3] !== undefined) {
      // Inline code is verbatim, never re-parsed.
      parts.push(<Fragment key={parts.length}>{codeWord(ink, m[3])}</Fragment>);
    } else {
      const style = m[4] !== undefined ? { bold: true } : m[5] !== undefined ? { italic: true } : { strikethrough: true };
      parts.push(<Fragment key={parts.length}>{emphasized({ ...ink, marks: { ...ink.marks, ...style } }, m[4] ?? m[5] ?? m[6] ?? "")}</Fragment>);
    }

    last = i + m[0].length;
  }

  if (last < text.length) parts.push(<Fragment key={parts.length}>{words(ink, text.slice(last))}</Fragment>);

  // Empty input still needs a child so the row isn't collapsed.
  return parts.length > 0 ? parts : text;
}

/**
 * Inline renderer with math (W4-07): split a prose line into text + inline `$…$` math spans, render
 * each math span as its LaTeX→unicode form, and pass the prose spans through the
 * normal inline renderer so links/emphasis/code stay intact. The splitter is currency-safe (`$5 and
 * $10` stays literal), so a line with no real inline math renders exactly as before.
 */
function renderInlineMath(ink: Ink, text: string): ReactNode {
  if (!hasInlineMath(text)) return renderInline(ink, text);
  const segments = splitInlineMath(text);
  if (segments.length === 1 && segments[0]!.kind === "text") return renderInline(ink, segments[0]!.value);
  return segments.map((seg, k) => seg.kind === "math"
    ? <Fragment key={k}>{plainWords({ ...ink, marks: { ...ink.marks, bold: true } }, bidiLtrText(seg.value))}</Fragment>
    : <Fragment key={k}>{renderInline(ink, seg.value)}</Fragment>);
}

/**
 * A line's content: `prose` renders text, and each picture is a row of its own that never wraps. A picture is only
 * its description and path, or that it is not there: nothing is opened for it by itself. The row of one that is there opens it with a click.
 */
function renderWithPictures({ theme, on, files }: Ink, line: string, width: number, prose: (text: string) => ReactNode): ReactNode {
  const titles: string[] = [];
  const segments = splitPictures(line, width, (title, written, room) => {
    titles.push(title);
    return pictureRow(title, written, room, isGone(written, files) ? "gone" : undefined);
  });
  if (segments === undefined) return prose(line);
  let pictureIndex = 0;
  return (
    <Box flexDirection="column">
      {segments.map((segment, k) => {
        if (segment.kind === "text") return <Fragment key={k}>{prose(segment.text)}</Fragment>;
        const title = titles[pictureIndex++] ?? "";
        return (
          <InlineMarkdownPicture
            key={k}
            theme={theme}
            on={on}
            files={files}
            title={title}
            source={segment.source ?? ""}
            fallbackText={segment.text}
            width={width}
          />
        );
      })}
    </Box>
  );
}

/** Words that wrap, straight at their left edge. */
function Prose({ ink, tone = "text", bold = false, italic = false, children }: { readonly ink: Ink; readonly tone?: Tone; readonly bold?: boolean; readonly italic?: boolean; readonly children: string }) {
  const marks = bold || italic ? { ...(bold ? { bold: true } : {}), ...(italic ? { italic: true } : {}) } : undefined;
  return (
    <Transform transform={withoutLooseSpace}>
      <Text wrap="wrap">{renderInlineMath({ ...ink, tone, ...(marks !== undefined ? { marks } : {}) }, children)}</Text>
    </Transform>
  );
}

/** Some letters of a line of code with their colour; without one they have the colour of the line. */
interface CodePiece {
  readonly text: string;
  readonly color?: string;
  readonly bold?: boolean;
  readonly backgroundColor?: string;
  readonly underline?: boolean;
}

/** The letters from one place to another, each with its colour. */
function piecesBetween(pieces: readonly CodePiece[], from: number, to: number, rowFill?: string): ReactNode {
  let at = 0;
  return pieces.map((piece, k) => {
    const [start, end] = [Math.max(0, from - at), Math.min(piece.text.length, to - at)];
    at += piece.text.length;
    if (end <= start) return null;
    const text = piece.text.slice(start, end);
    const bg = piece.backgroundColor ?? rowFill;
    if (piece.color === undefined && piece.bold !== true && piece.underline !== true && bg === undefined) {
      return <Fragment key={k}>{text}</Fragment>;
    }
    return (
      <Text
        key={k}
        {...(piece.color === undefined ? {} : { color: piece.color })}
        bold={piece.bold === true}
        {...(piece.underline === true ? { underline: true } : {})}
        {...(bg === undefined ? {} : { backgroundColor: bg })}
      >
        {text}
      </Text>
    );
  });
}

/** One line of code or of a change on its surface. A line that is too long goes on in the next rows, set in; copied it is one line. */
function CodeText({ line, pieces, room, wraps, color, rowFill }: { readonly line: string; readonly pieces: readonly CodePiece[]; readonly room: number; readonly wraps: boolean; readonly color: string; readonly rowFill?: string }) {
  const on = rowFill === undefined ? {} : { backgroundColor: rowFill };
  if (line === "") return <Text {...on}> </Text>;
  const rows = wraps ? foldCode(line, room) : [line];
  if (rows.length === 1) return <Text color={color} wrap="truncate-end" {...on}>{piecesBetween(pieces, 0, line.length, rowFill)}</Text>;
  const hang = codeHang(line, room);
  let from = 0;
  return (
    <Box flexDirection="column">
      {rows.map((row, k) => {
        const start = from;
        from += row.length;
        const shown = row.trimEnd();
        return (
          <RowOfLine key={k} setIn={k === 0 ? 0 : hang} {...(k === rows.length - 1 ? {} : { goesOnWith: row.slice(shown.length) })}>
            <Text color={color} wrap="truncate-end" {...on}>{shown === "" ? " " : piecesBetween(pieces, start, start + shown.length, rowFill)}</Text>
          </RowOfLine>
        );
      })}
    </Box>
  );
}

const coloured = (theme: WithTheme["theme"], tokens: readonly SyntaxToken[], on: Fill | undefined, isKnown: boolean): readonly CodePiece[] =>
  codePieces(tokens, isKnown).map(({ text, tone }) => tone === "text" ? { text } : { text, color: toneColour(theme, tone, on) });

/** A line that is finished is not drawn again when the next one is written. */
const CodeLine = memo(function CodeLine({ theme, line, tokens, isKnown, room, wraps }: WithTheme & { readonly isKnown: boolean; readonly line: string; readonly tokens: readonly SyntaxToken[]; readonly kinds: string; readonly room: number; readonly wraps: boolean }) {
  return <CodeText line={line} pieces={coloured(theme, tokens, "surface", isKnown)} room={room} wraps={wraps} color={toneColour(theme, "text", "surface")} />;
}, (a, b) => a.theme === b.theme && a.line === b.line && a.kinds === b.kinds && a.isKnown === b.isKnown && a.room === b.room && a.wraps === b.wraps);

const kindsOf = (tokens: readonly SyntaxToken[]): string => tokens.map(({ kind, text }) => `${kind}${text.length}`).join(" ");

/** What an added or a removed line stands on, and the colours of its words. Where there is no surface the words have the colour. */
function changeLook(theme: WithTheme["theme"], kind: DiffLineKind): { readonly fill: Fill; readonly words: string; readonly sign: string } {
  const fill: Fill = kind === "add" ? "added" : kind === "del" ? "removed" : "surface";
  const isFilled = fillOf(rolesOf(theme), fill) !== undefined;
  const sign = toneColour(theme, kind === "add" ? "good" : kind === "del" ? "bad" : "muted", fill);
  const isChange = kind === "add" || kind === "del";
  return { fill, sign, words: isChange && !isFilled ? sign : toneColour(theme, kind === "context" || isChange ? "text" : "muted", fill) };
}

/** The numbers of a line before and after the change. */
const lineNumbers = ({ oldNo, newNo }: { readonly oldNo?: number; readonly newNo?: number }, digits: number): string =>
  digits === 0 ? "" : `${String(oldNo ?? "").padStart(digits)} ${String(newNo ?? "").padStart(digits)}  `;

const LONGEST_DIFF_SYNTAX = 600;

/** Syntax + changed-word pieces for one diff line body (after its sign, if any). */
function diffCodePieces(
  theme: WithTheme["theme"],
  code: string,
  file: string | undefined,
  span: Span | undefined,
  wordFill: string | undefined,
  baseColor: string,
  fill: Fill,
): readonly CodePiece[] {
  const roles = rolesOf(theme);
  const language = roles.hasSurfaces && file !== undefined && code.length <= LONGEST_DIFF_SYNTAX ? languageOfFile(file) : undefined;
  const tokens = language === undefined ? [{ text: code, kind: "plain" as const }] : highlightLines([code], language)[0]!;
  const [from, to]: Span = span ?? [code.length, code.length];
  const isOnTint = wordFill?.startsWith("#") === true;
  let at = 0;
  return codePieces(tokens, language !== undefined).flatMap(({ text, tone }) => {
    const [start, end] = [at, (at += text.length)];
    const edges = [start, Math.min(end, Math.max(start, from)), Math.min(end, Math.max(start, to)), end];
    const own = tone === "text" ? baseColor : toneColour(theme, tone, fill);
    return [false, true, false].flatMap((isChanged, part): readonly CodePiece[] => {
      const segment = code.slice(edges[part], edges[part + 1]);
      if (segment === "") return [];
      if (!isChanged) return [{ text: segment, ...(own === baseColor ? {} : { color: own }) }];
      return [{
        text: segment,
        color: wordFill === undefined || isOnTint ? own : roles.bright,
        ...(!isOnTint ? { bold: true } : {}),
        ...(wordFill === undefined ? { underline: true } : { backgroundColor: wordFill }),
      }];
    });
  });
}

function DiffLines({ theme, info, body, room }: WithTheme & { readonly info: string; readonly body: readonly string[]; readonly room: number }) {
  const { lines, digits, cells } = numberedDiff(body);
  const roles = rolesOf(theme);
  const spans = changedWords(lines.map((line) => (line.kind === "add" || line.kind === "del" ? line.text : "")));
  const wraps = codeLinesWrap(body);
  let activeFile = codeFile(info);
  return (
    <>
      {lines.map((line, k) => {
        if (line.kind === "file") {
          const named = diffHeaderPath(line.text);
          if (named !== undefined) activeFile = named;
        }
        const { fill, words: colour, sign } = changeLook(theme, line.kind);
        const rowBg = fillOf(roles, fill);
        const isChange = (line.kind === "add" || line.kind === "del") && line.text.length > 0;
        const gutterColor = isChange && rowBg !== undefined ? sign : toneColour(theme, "dim", fill);
        const rawSpan = spans[k];
        const bodySpan: Span | undefined = rawSpan === undefined ? undefined : [Math.max(0, rawSpan[0] - 1), Math.max(0, rawSpan[1] - 1)];
        const wordFill = line.kind === "add" ? roles.addedWords : line.kind === "del" ? roles.removedWords : undefined;
        let pieces: readonly CodePiece[];
        if (isChange) {
          pieces = [
            { text: line.text[0]!, color: sign, bold: true },
            ...diffCodePieces(theme, line.text.slice(1), activeFile, bodySpan, wordFill, colour, fill),
          ];
        } else if (line.kind === "context" && activeFile !== undefined && roles.hasSurfaces) {
          pieces = diffCodePieces(theme, line.text, activeFile, undefined, undefined, colour, fill);
        } else if (line.kind === "file") {
          pieces = [{ text: line.text, color: toneColour(theme, "bright", fill), bold: true }];
        } else {
          pieces = [{ text: line.text }];
        }
        return (
          <FilledRow key={k} theme={theme} fill={fill}>
            {cells === 0 ? null : <Box flexShrink={0} width={cells}><Text color={gutterColor} {...(rowBg === undefined ? {} : { backgroundColor: rowBg })}>{lineNumbers(line, digits)}</Text></Box>}
            <CodeText line={line.text} pieces={pieces} room={room - cells} wraps={wraps} color={colour} {...(rowBg === undefined ? {} : { rowFill: rowBg })} />
          </FilledRow>
        );
      })}
    </>
  );
}

/** Code for a terminal that marks by itself: each line in one piece from the first column of the window, nothing before and behind it. */
function BareCode({ theme, info, body, margin }: WithTheme & { readonly info: string; readonly body: readonly string[]; readonly margin: number }) {
  const language = guessLanguage(info);
  const lines = isDiffFence(info) ? undefined : highlightLines(body, language);
  return (
    <Box flexDirection="column" marginLeft={-margin}>
      {body.map((line, k) => <Text key={k} color={theme.text} wrap="end">{line === "" ? " " : lines === undefined ? line : piecesBetween(coloured(theme, lines[k] ?? [], undefined, language !== "generic"), 0, line.length)}</Text>)}
    </Box>
  );
}

/** A block of code: its lines on a surface. It looks the same from its first line on. What is printed has no label: who marks a line there would copy it. */
function CodeBlock({ theme, info, body: written, source, whole, air }: WithTheme & { readonly info: string; readonly body: readonly string[]; readonly source: string; readonly whole: boolean; readonly air: number }) {
  const { columns, width, pad } = usePlace(undefined);
  const room = Math.max(1, width - 2 * pad);
  const body = written.map(codeWithoutTabs);
  const wraps = codeLinesWrap(body);
  if (whole && body.some((line) => cellWidth(line) > room)) return <BareCode theme={theme} info={info} body={written} margin={marginOf(columns)} />;
  const rawTag = info.trim().split(/[\s{:]/u, 1)[0]?.toLowerCase() ?? "";
  if (rawTag === "mermaid" && !whole) {
    const diagram = renderMermaidDiagram(body, room);
    if (diagram !== null) {
      return (
        <CodeCard theme={theme} file={codeFile(info)} label={`Mermaid · ${diagram.kind}`} source={source} isTight={air === 0}>
          {diagram.lines.map((ln, k) => (
            <Text key={k} color={toneColour(theme, "accent", "surface")} wrap="truncate-end">
              {ln.length > 0 ? ln : " "}
            </Text>
          ))}
        </CodeCard>
      );
    }
  }
  const language = guessLanguage(info);
  const lines = isDiffFence(info) ? undefined : keptTokens.of(body.join("\n"), language);
  return (
    <CodeCard theme={theme} file={codeFile(info)} label={whole ? undefined : codeLanguageLabel(info)} source={whole ? undefined : source} isTight={air === 0}>
      {lines === undefined
        ? <DiffLines theme={theme} info={info} body={body} room={room} />
        : lines.map((tokens, k) => <CodeLine key={k} theme={theme} line={body[k] ?? ""} tokens={tokens} isKnown={language !== "generic"} kinds={kindsOf(tokens)} room={room} wraps={wraps} />)}
    </CodeCard>
  );
}

/** One row of a table as it is laid out: borders, header cells, or body cells. */
function TableRow({ ink: { theme, files }, row, cells }: { readonly ink: Ink; readonly row: LaidRow; readonly cells: number }) {
  const { fill: on, tone, bold } = tableLook(row.isHead);
  // The first cell of an entry is no name of a column: it is what the entry is about.
  const toneOf = { head: tone, title: "bright", name: "muted", cell: tone, border: "rest" } as const;
  const parts = row.pieces.map(({ text, kind }, k) => kind === "gap" ? <Text key={k}>{text}</Text> : kind === "border" ? (
    <Text key={k} color={toneColour(theme, "rest", on)}>{text}</Text>
  ) : (
    <Text key={k} bold={kind === "title" || bold} color={toneColour(theme, toneOf[kind], on)}>
      {renderInlineMath({ theme, files, on }, text)}
    </Text>
  ));
  return (
    <DrawnTableRow theme={theme} isHead={row.isHead} cells={cells}>
      {/* Pieces of their own are placed by their column, so the rows of the table stand also where a terminal draws the text of a cell narrower than it was counted. */}
      {row.pieces.some(({ text }) => widthMayVary(text)) ? parts.map((part, k) => <Box key={k} flexShrink={0}>{part}</Box>) : <Text wrap="truncate-end">{parts}</Text>}
    </DrawnTableRow>
  );
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;

const QUOTE_RAIL_BORDER = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▎",
} as const;

/**
 * The empty rows above and below the lines of a block of code on its surface; without one it has none. The rows of a running answer are
 * counted with it (live-viewport.ts).
 */
export const codeAir = (theme: WithTheme["theme"], _rows: number | undefined): number =>
  rolesOf(theme).hasSurfaces ? 1 : 0;

/**
 * Pragmatic markdown → Ink. Each block renders on its own row inside a column Box.
 * Inline emphasis is Text-within-Text; block structure is Box. No <Box> ever nests
 * inside a <Text> (an Ink hard rule). Renders headings, emphasis/code, fenced blocks,
 * lists (bullet/numbered/task, nested with hanging indent), quotes, GitHub pipe tables,
 * and [label](url) links (styled label + an OSC-8 hyperlink for http/https
 * + the bare URL shown — nothing is fetched), and pictures as one line of text. Inline `$…$`, `\(…\)` and display `$$…$$`, `\[…\]` math render as
 * LaTeX→unicode (W4-07); currency and other non-math `$` stay literal. There are no lines: code stands on a surface, everything
 * else is apart by an empty row (withEvenGaps).
 */
export const Markdown = memo(function Markdown({ theme, text, columns, files, wholeCode = false }: MarkdownProps) {
  const { stdout } = useStdout();
  // Words, code and tables begin and end in the same columns.
  const page = answerColumns(columns ?? stdout?.columns ?? 80);
  const place = usePlace(windowAround(page));
  const ink: Ink = { theme, files, on: undefined };
  const lines = keptLines.of(text);
  const code = keptCode.of(text);
  let block = 0;
  const rows: ReactNode[] = [];
  const add = (row: (key: string) => ReactNode): void => { rows.push(row(`row-${rows.length}`)); };
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // ── Fenced code block (CommonMark matching marker, closing length >= opener, no trailing info) ──
    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen !== null) {
      const start = i;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !isMatchingFenceClose(lines[i] ?? "", fenceOpen)) {
        body.push(stripFenceIndent(lines[i] ?? "", fenceOpen.indent));
        i += 1;
      }
      // Consume the closing fence if present.
      if (i < lines.length) i += 1;
      const source = sourceOf(body, code[block]);
      block += 1;
      // S21: a stray empty fence (no body, no language) draws nothing.
      if (body.length === 0 && fenceOpen.info.length === 0) continue;
      const gaps = codeBlockGaps(lines, start, i);
      add((key) => (
        <Box key={key} flexDirection="column" marginTop={gaps.before} marginBottom={gaps.after}>
          <CodeBlock theme={theme} info={fenceOpen.info} body={body} source={source} whole={wholeCode} air={codeAir(theme, stdout?.rows)} />
        </Box>
      ));
      continue;
    }

    if (BOX_DRAWING_RE.test(line)) {
      add((key) => <Text key={key} color={theme.text} wrap="truncate-end">{line}</Text>);
      i += 1;
      continue;
    }

    // ── Display math block (`$$ … $$`, W4-07) — a standalone display equation
    //    renders as set-in unicode. Code fences are handled above, so `$$`
    //    inside a fence never reaches here; an unterminated `$$` returns null
    //    and falls through to prose (raw source preserved). ──────────────────
    const mathBlock = parseBlockMathAt(lines, i);
    if (mathBlock !== null) {
      add((key) => (
        <Box key={key} flexDirection="column" paddingLeft={SET_IN} width={page}>
          {mathBlock.body.map((ln, mi) => <Text key={mi} bold color={theme.text}>{ln.length > 0 ? ln : " "}</Text>)}
        </Box>
      ));
      i = mathBlock.next;
      continue;
    }

    // ── Empty row ──────────────────────────────────────────────────────
    if (line.trim().length === 0) {
      add((key) => <Text key={key}> </Text>);
      i += 1;
      continue;
    }

    // ── Horizontal rule (`---`, `***`, `___`): clean subtle BMP divider ─
    if (isThematicBreak(line)) {
      add((key) => (
        <Box key={key} width={page}>
          <Text color={toneColour(theme, "rest", undefined)} wrap="truncate-end">
            {frameSigns("─".repeat(Math.max(3, Math.min(page, 64))))}
          </Text>
        </Box>
      ));
      i += 1;
      continue;
    }

    // ── Table (GitHub pipe table) — layTable draws a clean BMP box grid or stacked entries. ──
    const table = parseTableAt(lines, i);
    if (table !== null) {
      const laid = layTable(table, page, pictureRow);
      add((key) => (
        <Box key={key} flexDirection="column">
          {laid.rows.map((row, k) => <TableRow key={k} ink={ink} row={row} cells={laid.cells ?? page} />)}
        </Box>
      ));
      i = table.next;
      continue;
    }

    // ── Heading: its weight says it, the first one has the colour of the star ─────
    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const tone: Tone = level === 1 ? "accent" : level === 2 ? ANSWER_TONES.heading : level === 3 ? "text" : "muted";
      add((key) => (
        <Box key={key} width={page}>
          {renderWithPictures(ink, heading[2] ?? "", page, (prose) => (
            <Prose ink={ink} tone={tone} bold>
              {prose}
            </Prose>
          ))}
        </Box>
      ));
      i += 1;
      continue;
    }

    // ── Blockquote: crisp `▎` accent rail spanning every wrapped line, exact SET_IN geometry ──
    const quote = parseQuote(line);
    if (quote) {
      const setIn = Math.min(SET_IN * quote.depth, Math.max(SET_IN, page - 8));
      const railMargin = Math.max(0, setIn - 3);
      const railPad = Math.max(0, setIn - railMargin - 1);
      add((key) => (
        <Box
          key={key}
          width={page - railMargin}
          marginLeft={railMargin}
          borderStyle={QUOTE_RAIL_BORDER}
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderLeftColor={toneColour(theme, "accent", undefined)}
          paddingLeft={railPad}
        >
          {renderWithPictures(ink, quote.text, page - setIn, (prose) => (
            <Prose ink={ink} tone={ANSWER_TONES.quote} italic>
              {prose === "" ? " " : prose}
            </Prose>
          ))}
        </Box>
      ));
      i += 1;
      continue;
    }

    // ── List item (task / bullet / numbered) — marker and body are sibling
    //    flex items so wrapped continuation lines hang cleanly under the text,
    //    not under the marker; `paddingLeft` nests children under their parent.
    //    Completed tasks (`- [x]` → ☑) render quieter. ─────────────────────
    const item = parseListItem(line);
    if (item !== null) {
      const isDone = item.kind === "task" && item.checked === true;
      const markerCells = cellWidth(item.marker);
      const bodyWidth = Math.max(1, page - item.indent - markerCells);
      add((key) => (
        <Box key={key} paddingLeft={item.indent} width={page}>
          {/* flexShrink=0 keeps the marker's full width when the body forces the row to wrap. */}
          <Box flexShrink={0}>
            <Text bold={item.kind === "bullet"} color={toneColour(theme, isDone ? ANSWER_TONES.done : ANSWER_TONES.number, undefined)}>
              {item.marker}
            </Text>
          </Box>
          <Box width={bodyWidth}>
            {renderWithPictures(ink, item.text, bodyWidth, (prose) => <Prose ink={ink} tone={isDone ? "muted" : "text"}>{prose}</Prose>)}
          </Box>
        </Box>
      ));
      i += 1;
      continue;
    }

    // ── Paragraph ──────────────────────────────────────────────────────
    add((key) => (
      <Box key={key} width={page}>
        {renderWithPictures(ink, line, page, (prose) => <Prose ink={ink}>{prose}</Prose>)}
      </Box>
    ));
    i += 1;
  }

  const answer = <Box flexDirection="column">{rows}</Box>;
  // Outside the chat nobody has said where the words stand: here.
  return place.pad > 0 && place.left === -place.pad ? answer : <InWords columns={windowAround(page)}>{answer}</InWords>;
});
