import { Box, Text, cellsAtMost, renderToString, useInput, useStdin, useStdout, type DOMElement, type Key } from "ink";
import stringWidth from "string-width";
import { absoluteLayoutOrigin } from "../hardware-cursor.js";
import { useSignWidths } from "../ink-widths.js";
import { asCounted, cellWidth, followWideSigns } from "../../cell-width.js"; import { insideMargins } from "../page.js";
import { HardwareCursor } from "./HardwareCursor.js";
import { slashQuestionHint } from "../../slash-question-channel.js";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { MouseButtonEvent } from "../mouse.js";
import type { WithTheme } from "../types.js";
import {
  carriesPasteMarker,
  COMPOSER_ALT_ENTER_MS,
  isUnambiguousEscape,
  createPasteBurstStateMachine,
  createPasteDecoder,
  isComposerCtrlEnterSequence,
  PASTE_BURST_CHAR_INTERVAL_MS,
  isComposerNewlineSequence,
  isKittyKeyReleaseSequence,
  PASTE_FLUSH_MS,
  sanitizePastedText,
  type TerminalInputEvent
} from "../terminal-input.js";
import { useLiveState } from "../live-state.js";
import { completeSlash } from "../complete.js";
import {
  resolveSlashArgEnter,
  resolveSlashMenuEnter,
  resolveSlashNoMatchEnter,
  markedSlashArg,
  slashMenuEnterTakes,
  slashOpensACard
} from "../slash-menu-enter.js";
import { CHOICE_HINT, GROUPS_HINT, SEARCH_HINT, SEND_HINT } from "./choice-hint.js";
import {
  SlashMenu, MENU_ROWS,
  SlashCommandHint,
  SlashNoMatchesHint,
  activeSlashCommandHint,
  slashMenuAction,
  type SlashMenuEntry
} from "./SlashMenu.js";
import { MENTION_READ_LIMIT_MS, keyBehindEnter, mentionBadgeLabel, mentionEnterSends, mentionEnterWaits, mentionMenuAction } from "./mention-menu.js";
import {
  slashArgChoices,
  slashArgDigitsPick,
  slashArgSourcesWithOverrides,
  type SlashArgChoiceOverrides,
  type SlashArgSources
} from "../slash-args.js";
import { computeSlashMenus, slashTabPieces, type SlashMenus } from "../slash-menu-state.js"; import { SLASH_MENU_ALL_TABS } from "../slash-menu-words.js";
import { slashRecency } from "../slash-fuzzy.js";
import { upLines } from "../up-lines.js";
import { slashCommandRequiresArgument } from "../slash-command-preview.js";
import { historySearchAction, type HistorySearchState } from "../history-search.js"; import { HistoryMenu } from "./HistoryMenu.js"; import { TYPE_TO_SEARCH } from "./found-words.js";
import { applyVimKey, vimModeHint, VIM_INSERT, type VimState } from "../vim-mode.js";
import { clipboardEmptyMessage, type TuiClipboardContent, type TuiClipboardReader } from "../clipboard-types.js";
import { bindingMatches, type KeyBindingSpec } from "../keymap.js";
import { boxHasKeys, mayHandOnNow } from "../keys-at-once.js"; import { usePaintedCursor } from "../painted-cursor.js"; import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "../motion.js";
import {
  activeMentionToken,
  completeMentionPathEntries,
  markedMention, mentionRows, type MentionRows, whyInRows,
  completeSkillMentions, mentionInMessage, unifiedMentionItems, type UnifiedMentionItem,
  searchedPath,
  splitMentionPath,
  type ChatCompletionFolder,
  type ChatCompletionListPathEntries,
  type ChatCompletionPathEntry
} from "../../input-completion.js"; import { QUESTION_NEW_MS } from "../question-times.js"; import { draftOnScreen, nameOnScreen } from "../../terminal-text-sanitizer.js"; import { keysHidden, LOOKS_LIKE_A_KEY, withHiddenKeys } from "../../hidden-keys.js"; import type { FoundPaths, ProjectFiles } from "../../project-files.js";
import type { ChatInputCostPreview } from "../../input-cost-preview.js"; import { formatInputCostPreview } from "../../input-cost-text.js";
import {
  collapsePasteAtCursor,
  continueBlockquotePaste,
  expandPasteAtCursor,
  expandPastePlaceholders,
  pasteInsert,
  pastePlaceholderSpans,
  pastesIn,
  placeholderSpanAfter,
  placeholderSpanBefore,
  renumberPastes,
  splitPastePlaceholders,
  type CollapsedPaste,
  type PasteInsert
} from "../paste-collapse.js";
import { createKillRing, kill, yankLatest, type KillRing } from "../kill-ring.js";
import { isRowEndChord, isRowStartChord, isWordDeleteChord, isWordLeftChord, isWordRightChord, wordLeft, wordRight } from "../composer-word-motion.js";
import { createComposerHistory, record, undo, redo, type ComposerHistory } from "../composer-history.js";
import { bidiCursorLogicalOffset, bidiCursorVisualOffset, bidiLayout, moveBidiCursor, resolveTuiBidiMode } from "../bidi.js";
import { regExpReplace, regExpTest } from "../../../own-fields.js";
import { isLowWindow, placeholderIn } from "../page.js"; import { rolesOf } from "../theme.js"; import { pieceWords, roomToWrite, WriteBox, type KeptMessage } from "./surface/WriteBox.js"; import type { BoxNote } from "../box-words.js"; import { toneColour, type Tone } from "./surface/Words.js";

/** Blinking cursor block appended after the text. */
const CURSOR_GLYPH = "▍";
/**
 * Probe once at module load whether Ink's `<Text inverse>` emits SGR 7 in this process.
 * When Chalk disables styling (`chalk.level === 0` — e.g. `FORCE_COLOR=0`, `--no-color`,
 * `TERM=dumb`, or non-TTY stdout), `<Text inverse>` strips SGR 7 completely; mid-line cursors
 * then fall back to prefixing `CURSOR_GLYPH` on blink-on so the caret stays visible without
 * inserting a phantom space on blink-off.
 */
function probeInkInverseSupport(): boolean {
  try {
    return renderToString(<Text inverse>x</Text>).includes("\u001b[7m");
  } catch {
    return false;
  }
}
const INK_INVERSE_SUPPORTED = probeInkInverseSupport();
/**
 * How long after the last edit the caret keeps blinking before resting VISIBLE (WOW-7 follow-up):
 * long enough that a mid-thought pause never freezes the caret, short enough that a draft typed and
 * abandoned stops repainting the tree. Any keystroke re-arms the full window.
 */
const COMPOSER_BLINK_REST_AFTER_MS = 30_000;
/** One VISUAL (post-wrap) composer line: its text + the cursor column WITHIN it (when the cursor sits on this line). */
export interface ComposerVisualLine {
  readonly text: string;
  readonly cursorCol?: number;
}

// I11 — grapheme-aware cursor steps AND wrap: ←/→/Backspace move and delete by user-perceived
// character (emoji, flags, ZWJ families, combining marks), not UTF-16 code units, so a 👍🏽 never
// splits into halves. One cached segmenter; segmenting the composer line per keypress is O(line).
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * The cells a terminal moves its cursor by for one letter: here the exact number is asked, not the most. Emoji of several
 * parts are drawn in two cells; in Hindi or Tamil the signs beside a letter have cells of their own.
 */
function graphemeCellWidth(g: string): number {
  if (g === "\t") return 2; // Ink draws a tab as two spaces
  const joined = stringWidth(asCounted(g));
  return joined === 1 ? cellsAtMost(g) : joined;
}

/** The columns the terminal's cursor moves by for `text`. */
export function displayWidth(text: string): number {
  let w = 0;
  for (const seg of GRAPHEMES.segment(text)) {
    w += graphemeCellWidth(seg.segment);
  }
  return w;
}

function displayColAtIndex(line: string, index: number): number {
  let x = 0;
  for (const seg of GRAPHEMES.segment(line)) {
    if (seg.index >= index) break;
    x += graphemeCellWidth(seg.segment);
  }
  return x;
}

function indexAtDisplayCol(line: string, col: number): number {
  if (col <= 0) return 0;
  let x = 0;
  for (const seg of GRAPHEMES.segment(line)) {
    const gw = graphemeCellWidth(seg.segment);
    if (x + gw > col) return seg.index;
    x += gw;
    if (x === col) return seg.index + seg.segment.length;
  }
  return line.length;
}

/** What wrapping counts: the most cells a terminal may take, so Ink never wraps a chunk again. */
function wrapCellWidth(text: string): number {
  return Math.max(displayWidth(text), cellsAtMost(text));
}

function bidiDisplayColAtIndex(line: string, index: number): number {
  const layout = bidiLayout(line);
  const visualIndex = bidiCursorVisualOffset(layout, index);
  return displayWidth(layout.text.slice(0, visualIndex));
}

function indexAtBidiDisplayCol(line: string, col: number): number {
  const layout = bidiLayout(line);
  const visualIndex = indexAtDisplayCol(layout.text, col);
  return bidiCursorLogicalOffset(layout, visualIndex);
}

/**
 * The rows of a line: broken behind a space, so that words stay whole; a word longer than a row, and text without spaces, where the row is
 * full. The space at the end of a full row stands in the cell that is kept behind the text. Joined, the rows are the line.
 */
function wrapByDisplayWidth(line: string, width: number): string[] {
  if (!Number.isFinite(width)) return [line];
  if (line.length === 0) return [""];
  if (regExpTest(PLAIN, line)) return wrapPlain(line, width);
  const chunks: string[] = [];
  let current = "";
  let currentWidth = 0;
  /** The part of the row that may stay behind when the next letter does not fit: up to its last space or wide letter. */
  let kept = 0;
  let keptWidth = 0;
  for (const { segment } of GRAPHEMES.segment(line)) {
    const cells = wrapCellWidth(segment);
    if (current.length > 0 && currentWidth + cells > width) {
      if (segment === " " && currentWidth === width) {
        chunks.push(`${current} `);
        current = "";
        currentWidth = kept = keptWidth = 0;
        continue;
      }
      const cut = kept > 0 ? kept : current.length;
      chunks.push(current.slice(0, cut));
      currentWidth -= kept > 0 ? keptWidth : currentWidth;
      current = current.slice(cut);
      kept = keptWidth = 0;
    }
    current += segment;
    currentWidth += cells;
    if (segment === " " || cells > 1) {
      kept = current.length;
      keptWidth = currentWidth;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The same for {@link PLAIN} text, without looking at each letter: an opened paste has thousands of lines. */
function wrapPlain(line: string, width: number): string[] {
  const rows: string[] = [];
  let start = 0;
  while (line.length - start > width) {
    const space = line.lastIndexOf(" ", start + width);
    const end = space >= start && space + 1 - start > 0 ? space + 1 : start + width;
    rows.push(line.slice(start, end));
    start = end;
  }
  if (start < line.length) rows.push(line.slice(start));
  return rows;
}

/** Printable ASCII: each character is one cell, and nothing in it is reordered. */
const PLAIN = /^[\x20-\x7e]*$/u;
/** The rows of the other lines of the draft, by width, bidi mode and text. Emptied when full: it only has to hold one draft. */
const rowsWithoutCursor = new Map<string, readonly ComposerVisualLine[]>();
followWideSigns(() => rowsWithoutCursor.clear());
const MOST_KEPT_LINES = 5_000;

/** The rows of a line in which the cursor does not stand. An opened paste has thousands of them, and each key asks for all. */
function lineRowsWithoutCursor(line: string, width: number): readonly ComposerVisualLine[] {
  if (regExpTest(PLAIN, line)) return line.length <= width ? [{ text: line }] : wrapPlain(line, width).map((text) => ({ text }));
  const key = `${width} ${resolveTuiBidiMode()} ${line}`;
  let rows = rowsWithoutCursor.get(key);
  if (rows === undefined) {
    rows = wrapByDisplayWidth(line, width).map((text) => ({ text: bidiLayout(text).text }));
    if (rowsWithoutCursor.size >= MOST_KEPT_LINES) rowsWithoutCursor.clear();
    if (line.length <= 1_000) rowsWithoutCursor.set(key, rows);
  }
  return rows;
}

/**
 * S10 — width-aware soft-wrap with a HANGING INDENT. Splits `value` on explicit newlines, then wraps each
 * logical line into rows of `width` DISPLAY CELLS (CJK/emoji are 2, so a 4-cell box holds two
 * ideographs, not four), words whole. Maps the `cursor` (a global index into `value`) to its visual line + column
 * so the block renders in the right place. `width <= 0` disables wrapping (one visual line per
 * logical line — the no-`columns` fallback). Pure + testable; pre-wrapping into short lines means
 * Ink never re-wraps them, so the layout is fully controlled.
 */
export function composerVisualLines(value: string, cursor: number, width: number): readonly ComposerVisualLine[] {
  const w = width > 0 ? width : Infinity;
  const logical = value.split("\n");
  const out: ComposerVisualLine[] = [];
  let offset = 0; // global char index where the current logical line starts
  for (const line of logical) {
    if (cursor < offset || cursor > offset + line.length) {
      for (const row of lineRowsWithoutCursor(line, w)) out.push(row);
      offset += line.length + 1;
      continue;
    }
    const chunks = wrapByDisplayWidth(line, w);
    let cursorChunk = -1;
    let cursorColInChunk = 0;
    const col = cursor - offset; // string index into this logical line
    if (w === Infinity) {
      cursorChunk = 0;
      cursorColInChunk = col;
    } else {
      let acc = 0;
      cursorChunk = 0;
      for (let ci = 0; ci < chunks.length; ci += 1) {
        const next = acc + (chunks[ci]?.length ?? 0);
        if (col < next || ci === chunks.length - 1) {
          cursorChunk = ci;
          cursorColInChunk = col - acc;
          break;
        }
        acc = next;
      }
      // Caret past a chunk that exactly fills the box → a fresh visual line, ASCII and CJK alike.
      if (col === line.length && chunks.length > 0 && wrapCellWidth(chunks[chunks.length - 1] ?? "") >= w) {
        chunks.push("");
        cursorChunk = chunks.length - 1;
        cursorColInChunk = 0;
      }
    }
    chunks.forEach((logicalText, ci) => {
      const layout = bidiLayout(logicalText);
      const visualText = layout.text;
      const visualCursor = ci === cursorChunk ? bidiCursorVisualOffset(layout, cursorColInChunk) : undefined;
      out.push(visualCursor === undefined ? { text: visualText } : { text: visualText, cursorCol: visualCursor });
    });
    offset += line.length + 1; // +1 for the consumed "\n"
  }
  return out;
}

/**
 * The place in `value` that stands in cell `col` of row `row` of {@link composerVisualLines}, both counted from 0. What stands left of the
 * text is its begin, and what is right of it is the end of that row, not the begin of the next one. A folded paste is one thing: the
 * cursor goes to the nearer side of it.
 */
export function composerOffsetAt(value: string, cursor: number, width: number, row: number, col: number): number {
  const w = width > 0 ? width : Infinity;
  let offset = 0;
  let left = Math.max(0, row);
  let at = value.length;
  for (const line of value.split("\n")) {
    const chunks = w === Infinity || line === "" ? [line] : wrapByDisplayWidth(line, w);
    // The row that the cursor has for itself behind a full one.
    if (line !== "" && cursor === offset + line.length && wrapCellWidth(chunks.at(-1) ?? "") >= w) chunks.push("");
    if (left < chunks.length) {
      const chunk = chunks[left]!;
      const isLast = left === chunks.length - 1;
      const inChunk = indexAtBidiDisplayCol(chunk, col);
      const start = offset + chunks.slice(0, left).reduce((sum, { length }) => sum + length, 0);
      at = start + (inChunk >= chunk.length && !isLast ? graphemeSpanAt(chunk, chunk.length - 1).start : inChunk);
      break;
    }
    left -= chunks.length;
    offset += line.length + 1;
  }
  const paste = pastePlaceholderSpans(value).find(({ start, end }) => start < at && at < end);
  return paste === undefined ? at : at - paste.start < paste.end - at ? paste.start : paste.end;
}

/** Rows of the terminal that stay free for the frame, the hint and the status line below a long draft. */
const ROWS_BESIDE_DRAFT = 10;

/**
 * Which rows of the draft are drawn: all that fit the terminal, else the ones around the cursor. A box taller than the
 * terminal pushed the chat out of it, and each key wrote all of its rows again, 2,000 of them in 0.4 s.
 */
export function draftWindow(total: number, cursorRow: number, terminalRows: number | undefined): { readonly start: number; readonly end: number } {
  const most = terminalRows === undefined ? total : Math.max(3, terminalRows - ROWS_BESIDE_DRAFT);
  if (total <= most) return { start: 0, end: total };
  const start = Math.min(Math.max(0, Math.max(0, cursorRow) - Math.floor(most / 2)), total - most);
  return { start, end: start + most };
}
const hiddenRowsText = (count: number, where: "above" | "below"): string => `${count.toLocaleString("en-US")} more line${count === 1 ? "" : "s"} ${where}`;

/** One styled run within a visual composer line (plain text, atomic paste token, or active mid-line cursor cell). */
export interface ComposerLineRun {
  readonly text: string;
  readonly isToken: boolean;
  readonly isCursor: boolean;
  readonly isSelected?: boolean;
}

const COMPOSER_WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Select the word (or non-space token) containing `offset` in composer text. */
export function composerWordRange(text: string, offset: number): { readonly from: number; readonly to: number } {
  if (text.length === 0) return { from: 0, to: 0 };
  const idx = Math.max(0, Math.min(text.length - 1, offset));
  const ch = text[idx]!;
  if (/\s/u.test(ch)) {
    let from = idx;
    let to = idx + 1;
    while (from > 0 && /\s/u.test(text[from - 1]!)) from -= 1;
    while (to < text.length && /\s/u.test(text[to]!)) to += 1;
    return { from, to };
  }
  const matchWord = COMPOSER_WORD_CHAR.test(ch);
  let from = idx;
  let to = idx + 1;
  while (from > 0 && COMPOSER_WORD_CHAR.test(text[from - 1]!) === matchWord && !/\s/u.test(text[from - 1]!)) from -= 1;
  while (to < text.length && COMPOSER_WORD_CHAR.test(text[to]!) === matchWord && !/\s/u.test(text[to]!)) to += 1;
  return { from, to };
}

/** Select the entire logical line containing `offset` in composer text. */
export function composerLineRange(text: string, offset: number): { readonly from: number; readonly to: number } {
  if (text.length === 0) return { from: 0, to: 0 };
  const idx = Math.max(0, Math.min(text.length, offset));
  const prevNl = text.lastIndexOf("\n", Math.max(0, idx - 1));
  const nextNl = text.indexOf("\n", idx);
  return { from: prevNl < 0 ? 0 : prevNl + 1, to: nextNl < 0 ? text.length : nextNl };
}

/** Overlay a character selection `[selStart, selEnd)` onto visual line runs without shifting columns. */
export function applySelectionToLineRuns(
  runs: readonly ComposerLineRun[],
  selStart: number,
  selEnd: number,
): readonly ComposerLineRun[] {
  if (selEnd <= selStart) return runs;
  const out: ComposerLineRun[] = [];
  let pos = 0;
  for (const run of runs) {
    const end = pos + run.text.length;
    if (end <= selStart || pos >= selEnd) {
      out.push(run);
    } else {
      const a = Math.max(pos, selStart) - pos;
      const b = Math.min(end, selEnd) - pos;
      if (a > 0) out.push({ ...run, text: run.text.slice(0, a) });
      out.push({ ...run, text: run.text.slice(a, b), isSelected: true });
      if (b < run.text.length) out.push({ ...run, text: run.text.slice(b) });
    }
    pos = end;
  }
  return out;
}

export interface ComposerLineRenderPlan {
  readonly runs: readonly ComposerLineRun[];
  /** True when the cursor sits past the end of `text` (or on an empty visual line) and draws the trailing block glyph. */
  readonly trailingCursor: boolean;
}

/** The `[start, end)` UTF-16 span of the grapheme cluster covering `index` in `text`. */
function graphemeSpanAt(text: string, index: number): { readonly start: number; readonly end: number } {
  for (const seg of GRAPHEMES.segment(text)) {
    const end = seg.index + seg.segment.length;
    if (end > index) {
      return { start: seg.index, end };
    }
  }
  return { start: text.length, end: text.length };
}

/**
 * Split a visual composer line into paste-aware render runs. When the cursor sits inside `text`,
 * the grapheme UNDER the cursor is marked `isCursor` so the renderer highlights it in place instead
 * of inserting an extra glyph cell (which splits words and turns into a phantom space on blink-off).
 * End-of-line cursors set `trailingCursor` so the trailing `▍` stays unchanged.
 */
export function composerLineRuns(text: string, cursorCol: number | undefined): ComposerLineRenderPlan {
  const segments = splitPastePlaceholders(text);
  if (cursorCol === undefined) {
    return {
      runs: segments.map((seg) => ({ text: seg.text, isToken: seg.isToken, isCursor: false })),
      trailingCursor: false
    };
  }
  const col = Math.max(0, cursorCol);
  if (col >= text.length) {
    return {
      runs: segments.map((seg) => ({ text: seg.text, isToken: seg.isToken, isCursor: false })),
      trailingCursor: true
    };
  }
  const span = graphemeSpanAt(text, col);
  const runs: ComposerLineRun[] = [];
  let offset = 0;
  for (const seg of segments) {
    const segStart = offset;
    const segEnd = segStart + seg.text.length;
    offset = segEnd;
    if (segEnd <= span.start || segStart >= span.end) {
      runs.push({ text: seg.text, isToken: seg.isToken, isCursor: false });
      continue;
    }
    const ovStart = Math.max(segStart, span.start);
    const ovEnd = Math.min(segEnd, span.end);
    if (ovStart > segStart) {
      runs.push({ text: seg.text.slice(0, ovStart - segStart), isToken: seg.isToken, isCursor: false });
    }
    runs.push({ text: seg.text.slice(ovStart - segStart, ovEnd - segStart), isToken: seg.isToken, isCursor: true });
    if (ovEnd < segEnd) {
      runs.push({ text: seg.text.slice(ovEnd - segStart), isToken: seg.isToken, isCursor: false });
    }
  }
  return { runs, trailingCursor: false };
}

/** How a submit should be routed. */
export interface ComposerSubmitOptions {
  /**
   * F2 — send this line to the model as a MESSAGE even though it starts with `/`. Set only when the
   * user accepted the "send it as a message" offer on a line the command registry did not know.
   */
  readonly asMessage?: boolean;
}

/** External draft store allowing Composer to repaint keystrokes without re-rendering ChatApp. */
export interface ComposerDraftStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getPaintedText: () => string;
  /** Where the cursor stood in this text in the box before, which this one takes the place of. Absent, or another text: its end. */
  readonly cursorIn?: (text: string) => number | undefined;
  /** Is told how to ask this box for its text and its cursor. */
  readonly follow?: (place: () => { readonly text: string; readonly cursor: number }) => void;
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {};
const EMPTY_STRING_SNAPSHOT = (): string => "";
const EMPTY_SLASH_ENTRIES: readonly SlashMenuEntry[] = [];

/** The cursor of an empty box: over the first of the grey words, so that they begin where the person's own will. */
const ComposerCaret = memo(function ComposerCaret({
  color,
  letter,
  letterColor,
  blinking,
  lastEditAtRef,
  wakeRef,
}: {
  readonly color: string;
  readonly letter: string;
  readonly letterColor: string;
  readonly blinking: boolean;
  readonly lastEditAtRef: { current: number };
  readonly wakeRef: { current: (() => void) | undefined };
}) {
  const [cursorOn, setCursorOn] = useState(true);
  const [armCount, setArmCount] = useState(0);
  const restedRef = useRef(false);

  wakeRef.current = () => {
    if (restedRef.current) {
      restedRef.current = false;
      setArmCount((c) => c + 1);
    }
  };

  useEffect(() => {
    if (!blinking) {
      restedRef.current = false;
      setCursorOn(true);
      return;
    }
    restedRef.current = false;
    setCursorOn(true);
    const timer = setInterval(() => {
      if (Date.now() - lastEditAtRef.current >= COMPOSER_BLINK_REST_AFTER_MS) {
        clearInterval(timer);
        restedRef.current = true;
        setCursorOn(true);
        return;
      }
      setCursorOn((on) => !on);
    }, 500);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
    return () => {
      clearInterval(timer);
    };
  }, [blinking, armCount, lastEditAtRef]);

  // Where nothing can be drawn reversed the cursor is a sign of its own before them.
  if (!INK_INVERSE_SUPPORTED || letter === "")
    return <><Text color={color}>{cursorOn ? CURSOR_GLYPH : " "}</Text><Text color={letterColor}>{letter}</Text></>;
  return cursorOn ? <Text color={color} inverse>{letter}</Text> : <Text color={letterColor}>{letter}</Text>;
});

export interface ComposerProps extends WithTheme {
  /**
   * Argument menus that replace a command's fixed set for this session — the model-aware `/effort` and
   * `/fast` menus, which list only what the current model takes. Absent: every command keeps its fixed set.
   */
  readonly slashArgChoiceOverrides?: SlashArgChoiceOverrides;
  readonly value?: string;
  readonly draftStore?: ComposerDraftStore;
  readonly uncontrolledDraft?: boolean;
  readonly onChange: (v: string) => void;
  readonly onSubmit: (v: string, options?: ComposerSubmitOptions) => void;
  /** Asked before Enter does anything: true when it is still the key that closed the card before the composer. */
  readonly holdsEnter?: (draft: string) => boolean;
  readonly placeholder?: string;
  readonly busy?: boolean;
  /** `off` (`/motion off`, `/access on`): the cursor that is drawn here stands still. */
  readonly motion?: MotionLevel;
  /**
   * OMEGA-QA-011 — a slash command's question is open and the composer is answering it, so Enter
   * submits the answer and Esc cancels the command rather than driving a turn.
   */
  readonly answeringQuestion?: boolean;
  readonly history?: readonly string[];
  /** So many lines at its beginning are from earlier chats: Up offers no command among them. */
  readonly olderHistory?: number;
  /** Known slash command names for Tab completion + the candidate hint row. */
  readonly commands?: readonly string[];
  /** Slash commands with summaries — drives the vertical dropdown menu. Falls back to `commands`. */
  readonly commandEntries?: readonly SlashMenuEntry[];
  /**
   * Value lists known only at run time, keyed by command (`/model` → the ids this session can switch to).
   * They open the same value picker as the built-in lists (`/effort`, `/theme`, …).
   */
  readonly argumentChoices?: SlashArgSources;
  /** The value of a command that is in use now (`/effort` → `medium`): its line is the marked one when the list opens. */
  readonly argumentNow?: (command: string) => string | undefined;
  /**
   * The names the chat answers that no list offers: the maintainer commands and their aliases (the menus, palette and Tab
   * completion offer them only with OMEGA_MAINTAINER=1; OT-FIX-TUI-1-d) and the hidden retired names (`/profile`, `/yolo`).
   * Enter runs each exactly as typed — never the listed command it prefixes — and none shows "No command".
   */
  readonly unlistedCommandTokens?: readonly string[];
  /** Does the session run this name? For the skills, plugin commands and workflows that none of the lists holds. */
  readonly answersCommand?: (token: string) => boolean;
  /** Does this name go to a connected server? The card says that no command here has it, and Enter sends it as typed. */
  readonly sentToServer?: (token: string) => boolean;
  /**
   * Lists a directory's entries (governed by the mention sandbox) for `@`-path completion (I4). When
   * absent, the `@`-mention dropdown is simply never shown — typed `@paths` still attach on submit.
   */
  readonly listPathEntries?: ChatCompletionListPathEntries;
  /** Searches the whole project for the letters typed after `@`. */
  readonly findPaths?: ProjectFiles["find"];
  /** Bare, slash-safe skill names to offer beside file paths in the `@`-mention menu. */
  readonly skillMentionNames?: readonly string[];
  /** Known agent names surfaced in the unified `@` mention popup (`agent` badge). */
  readonly agentMentionNames?: readonly string[];
  /** Optional frecency scorer for `@` mention ranking (higher ranks earlier). */
  readonly mentionFrecencyScore?: (candidate: string) => number;
  /** Whether this controller can accept local file attachments. Defaults to true for local TUI mounts. */
  readonly attachmentsEnabled?: boolean;
  /** Estimates newly attached @file or /load content while the draft is pending. */
  readonly previewInputCost?: (input: string) => Promise<ChatInputCostPreview | undefined>;
  /**
   * Keep the terminal's own cursor visible at the insertion point (the hardware cursor option that
   * `/access on` turns on), for screen magnifiers and readers that follow the cursor.
   */
  readonly hardwareCursor?: boolean;
  /** True while the terminal's cursor stands in the input. */
  readonly cursorInInputRef?: RefObject<boolean>;
  /**
   * Set to a function while this box stands there: it puts the cursor to a cell of the window (counted from 1, as the mouse reports it),
   * and says whether that cell is in the rows of the text.
   */
  readonly clickRef?: RefObject<((row: number, col: number) => boolean) | undefined>;
  /** Full mouse button handler for composer drag-selection, double-click word, triple-click line, and copy-on-release. */
  readonly mouseRef?: RefObject<((event: MouseButtonEvent) => boolean) | undefined>;
  /** Called when the user finishes a drag/double-click/triple-click selection inside the composer. */
  readonly onCopySelection?: (text: string) => void;
  /** Exposes explicit copy of active composer mouse selection (used by Ctrl+C / Ctrl+Shift+C). */
  readonly copySelectedRef?: RefObject<(() => boolean) | undefined>;
  /** Terminal width — sizes the bordered input box to fill the row. */
  readonly columns?: number;
  /** The height of the window: a low one has no empty rows in the box. */
  readonly rows?: number | undefined;
  /** The text is a message that came back: it stands there marked, as one thing that Enter sends and a letter replaces (refused-message.ts). */
  readonly isReturned?: boolean;
  /** The messages that wait. */
  readonly kept?: readonly KeptMessage[];
  /** What a key does now or has just done, for a moment, in the last row of the box. */
  readonly said?: string | undefined;
  /** It is a warning, not only a hint. */
  readonly isSaidStrongly?: boolean;
  /** What it says for as long as nothing nearer is to be said. */
  readonly note?: BoxNote | undefined;
  /**
   * I7 — reports reverse-history-search open/closed so App's global handler can stand down (Esc and
   * Ctrl-G belong to the search while it's active; Ink runs every active useInput for each key).
   */
  readonly onHistorySearchActive?: (active: boolean) => void;
  /** Reports slash/mention dropdown menu open/closed so Esc+key stays a list close in the input guard. */
  readonly onMenuActiveChange?: (active: boolean) => void;
  /**
   * I6 — Ctrl-V: read the system clipboard. Text inserts at the cursor; an image inserts an `@path`
   * mention (the submit path attaches it as a real file). Absent ⇒ Ctrl-V is inert (tests, no TTY).
   */
  readonly readClipboard?: TuiClipboardReader;
  /** K2 — vim mode (`/vim`). Esc → NORMAL (motions/operators), i/a/… → back to INSERT. */
  readonly vimEnabled?: boolean;
  /** Optional permission/agent mode (`default`, `plan`, `auto-edit`, `full-access`) to tint the composer rail. */
  readonly mode?: string | undefined;
  /** K1 — rebindable chord for reverse history search (default ctrl+r). */
  readonly historySearchBinding?: KeyBindingSpec;
  /** K1 — rebindable chord for the clipboard paste (default ctrl+v). */
  readonly clipboardBinding?: KeyBindingSpec;
  /** K1 — rebindable chord for inserting a newline (default ctrl+j). */
  readonly newlineBinding?: KeyBindingSpec;
  /** K1 — rebindable chord for submitting the draft (default enter). */
  readonly submitBinding?: KeyBindingSpec;
  /**
   * W1-13 — a big paste just collapsed into an atomic `[pasted N lines — sent in full]` token; the
   * payload is reported here so App's ledger can expand it back at submit. Absent ⇒ big pastes
   * insert verbatim (no ledger to keep the token's promise true).
   */
  readonly onPasteCollapsed?: (paste: CollapsedPaste) => void;
  /** A pasted text, big or small, landed in the draft. */
  readonly onPasted?: (text: string, atStart: boolean) => void;
  /** Lines without a paste mark went into the box. They can be a message that was typed with its Enter: nothing was sent. */
  readonly onLinesKept?: () => void;
  /** Existing paste payloads, used by Ctrl-L to expand and Ctrl-Shift-L to collapse at the cursor. */
  readonly pasteLedger?: () => readonly CollapsedPaste[];
  /** The draft now shows text from elsewhere (history, undo): these are the pastes behind its tokens. */
  readonly onPastesRestored?: (pastes: readonly CollapsedPaste[]) => void;
  /** The pastes behind the tokens of `history[index]`. */
  readonly historyPastes?: (index: number) => readonly CollapsedPaste[];
  /** Ctrl-L where no paste stands under the cursor: the whole screen is drawn anew. */
  readonly onDrawAgain?: () => void;
  /**
   * W2-13 — a bare `?` typed into an EMPTY composer pops the state-aware quick-help sheet. Only an
   * empty buffer triggers it (a `?` mid-text is left untouched); absent ⇒ `?` types verbatim.
   */
  readonly onQuickHelp?: () => void;
  /**
   * The composer just USED an Esc for itself — closed a dropdown or panel, cleared a lone `/`/`@`
   * trigger, or left vim INSERT. App runs its own Esc (interrupt a turn, clear a draft) on the same
   * keypress, in an order Ink does not fix, so it asks after the fact and stands down.
   */
  readonly onEscapeConsumed?: () => void;
  /** Down below the last line of the message, with no older message shown: what stands under the box. */
  readonly onBelow?: () => void;
  /** Up, Down, Enter and Esc belong to rows above or below the box for now: it shows no cursor. Every letter comes here and gives them back. */
  readonly isAside?: boolean;
  /** What stands in the empty box waits for a key of the person now: it is said as a question, not as a quiet hint. */
  readonly isAsked?: boolean;
  /** Asked before each key, for several of them can come before the box is drawn again: this one is for the rows below the box (use-agent-rows.ts). */
  readonly isForRows?: (key: Key) => boolean;
  /** Return true when plain Ctrl-Z suspended the terminal; otherwise it undoes, as Ctrl-Shift-Z always does. */
  readonly onSuspend?: () => boolean;
  /**
   * Holds a function while the composer is on screen. App calls it at the start of each key: Ink runs the two key
   * handlers in no fixed order, and a message whose Enter still waits for a folder must be gone before a shortcut of
   * App (Ctrl-G, Ctrl-S) reads the draft.
   */
  readonly sendWaitingEnter?: RefObject<((input: string, key: Key) => void) | undefined>;
  /**
   * Asked before each key: does an earlier Esc still owe the draft a clear? App waits out the ⌥⏎
   * window before it clears, and the next key can come before that timer runs. True means App has just
   * cleared the draft, so this key acts on an empty line.
   */
  readonly settleDueEscape?: () => boolean; /** ↑ in an empty box: take the last message that waits back out, to change it. */ readonly takeWaiting?: () => string | undefined;
  /**
   * Ctrl-D on an EMPTY draft (EOF). The composer decides on the draft as it was before the key, so a
   * Ctrl-D that deletes the last character never also ends the session. Absent ⇒ Ctrl-D is inert there.
   */
  readonly onEndOfInput?: () => void;
  /**
   * F2 — a line App put back into the composer because the command registry did not know its first
   * token (`/fix the bug`). While the draft is still exactly this text, the footer offers ⏎ to send
   * it as a message and Enter does that.
   */
  readonly messageDraft?: string;
  /** What the footer says about `messageDraft`, for a message that was not sent for another reason than a key in it. */
  readonly messageDraftNote?: string;
  /**
   * There while `messageDraft` is a message that came back, and stands in the box like marked text: what is typed or pasted
   * takes its place, which is said here. It comes back when the box is emptied again.
   */
  readonly onMessageDraftReplaced?: () => void;
  /** An arrow, Backspace or another key that changes text was pressed in it: from now on it is a draft like any other. */
  readonly onMessageDraftEdited?: () => void;
}

const DEFAULT_SEARCH_BINDING: KeyBindingSpec = { ctrl: true, meta: false, input: "r" };
const DEFAULT_CLIPBOARD_BINDING: KeyBindingSpec = { ctrl: true, meta: false, input: "v" };
const DEFAULT_NEWLINE_BINDING: KeyBindingSpec = { ctrl: true, meta: false, input: "j" };

/**
 * With newline bound to plain Enter, a `/command` draft still runs on Enter. Many terminals send
 * Ctrl+Enter as a bare CR, so without this a `submit=ctrl+enter` keymap could never send anything,
 * not even the `/keymap reset` that undoes it.
 */
function slashEnterOverridesNewline(binding: KeyBindingSpec, input: string, key: ComposerKey, value: string): boolean {
  return binding.input === "enter" && !binding.ctrl && !binding.meta && binding.shift !== true
    && bindingMatches(binding, input, key) && value.trimStart().startsWith("/");
}
const DEFAULT_SUBMIT_BINDING: KeyBindingSpec = { ctrl: false, meta: false, input: "enter" };
/** One shared empty list, so an absent `unlistedCommandTokens` keeps the known-token memo stable. */
const NO_UNLISTED_COMMAND_TOKENS: readonly string[] = [];
/** The same for an absent `history`, which the recent-use memo reads. */
const NO_HISTORY: readonly string[] = [];

/** How long after an early paste flush later chunks still count as that paste (ms); see `pasteRecoveryUntil`. */
const PASTE_RECOVERY_MS = 1_000;

/** How many un-echoed emissions the composer remembers; see `emittedRef`. Bounded, never grows. */
const EMITTED_MEMORY = 64;

/** The result of folding one keypress over the composer's editable state. */
export interface ComposerKeyResult {
  readonly value: string;
  readonly historyIndex: number;
  /** Cursor index into `value` (0..length) after the key. */
  readonly cursor: number;
  /** When set, the user pressed Return to submit this exact text. */
  readonly submit?: string;
  /**
   * W1-13 — when set, this keypress was a big paste that collapsed into an atomic token: `value`
   * holds the token, this holds the payload. The shell reports it up so App's ledger can swap the
   * payload back in at submit ("sent in full" stays true).
   */
  readonly collapsedPaste?: CollapsedPaste;
  /**
   * W4-06 — text this keypress cut from the line (`⌃K`/`⌃U`/`⌃W`). The shell pushes it onto the
   * Emacs-style kill ring so `⌃Y` can yank it back (even after a submit). Absent when the key removed
   * nothing (e.g. `⌃K` at end-of-line) so a blank entry never shadows a real cut.
   */
  readonly killed?: string;
  /**
   * W5-01 — the live draft this keypress PARKED so history recall could borrow the line. Threaded
   * back through {@link ComposerState.draft} on the next keypress and given back when ↓ walks past the
   * newest entry; see the rationale there.
   */
  readonly draft?: string;
}

/** Start index of the line containing `c` (after the previous newline, or 0). */
function lineStart(v: string, c: number): number {
  const nl = v.lastIndexOf("\n", c - 1);
  return nl === -1 ? 0 : nl + 1;
}
/** End index of the line containing `c` (the next newline, or end of value). */
function lineEnd(v: string, c: number): number {
  const nl = v.indexOf("\n", c);
  return nl === -1 ? v.length : nl;
}
/** Where the cursor stands among the rows of its line, as the box draws them. */
interface CursorRow {
  readonly rows: readonly string[];
  readonly row: number;
  /** Index into the draft of the first letter of that row. */
  readonly begins: number;
  /** The column of the cursor in its row. */
  readonly column: number;
}
function cursorRowIn(v: string, c: number, width: number): CursorRow {
  const start = lineStart(v, c);
  const end = lineEnd(v, c);
  const rows = wrapByDisplayWidth(v.slice(start, end), width);
  if (c === end && wrapCellWidth(rows.at(-1) ?? "") >= width) rows.push(""); // behind a full row the cursor has a row of its own
  let row = 0;
  let begins = start;
  while (row < rows.length - 1 && c >= begins + rows[row]!.length) {
    begins += rows[row]!.length;
    row += 1;
  }
  return { rows, row, begins, column: bidiDisplayColAtIndex(rows[row]!, c - begins) };
}
/** The place in `row` under `column`. The end of a row that goes on below is the beginning of the next one, so there it is one letter less. */
function placeInRow(row: string, column: number, goesOn: boolean): number {
  const at = indexAtBidiDisplayCol(row, column);
  return goesOn && at >= row.length ? graphemeBefore(row, row.length) : at;
}
/**
 * The same column one row higher, as the box draws the rows: a long sentence has several, with no line break in it. Undefined on the
 * first row. The end of a line stays the end, so that Up and then Down on uneven lines does not lose the tail.
 */
function cursorOneRowUp(v: string, c: number, width: number): number | undefined {
  const { rows, row, begins, column } = cursorRowIn(v, c, width);
  if (row > 0) {
    const above = rows[row - 1]!;
    return begins - above.length + placeInRow(above, column, true);
  }
  if (begins === 0) return undefined;
  const end = begins - 1;
  if (c === lineEnd(v, c)) return end;
  const last = wrapByDisplayWidth(v.slice(lineStart(v, end), end), width).at(-1) ?? "";
  return end - last.length + placeInRow(last, column, false);
}
/** The same one row lower; undefined on the last row. */
function cursorOneRowDown(v: string, c: number, width: number): number | undefined {
  const { rows, row, begins, column } = cursorRowIn(v, c, width);
  if (row < rows.length - 1) return begins + rows[row]!.length + placeInRow(rows[row + 1]!, column, row + 1 < rows.length - 1);
  const end = lineEnd(v, c);
  if (end >= v.length) return c < end && wrapCellWidth(rows[row]!) >= width ? end : undefined; // behind a full row the end has its own
  const below = wrapByDisplayWidth(v.slice(end + 1, lineEnd(v, end + 1)), width);
  return c === end && below.length === 1 ? lineEnd(v, end + 1) : end + 1 + placeInRow(below[0]!, column, below.length > 1);
}

/**
 * W1-13 — a vertical move never leaves the caret inside a paste token (typing there would break the token,
 * and its payload would not be swapped back at submit): ↑ snaps to the token's start, ↓ to its end, so the
 * caret still moves the way it was going.
 */
function snapOutOfToken(v: string, c: number, dir: -1 | 1): number {
  const span = placeholderSpanAfter(v, c);
  if (span === undefined || span.start === c) return c;
  return dir < 0 ? span.start : span.end;
}

function hasNonAscii(input: string): boolean {
  return [...input].some((ch) => (ch.codePointAt(0) ?? 0) > 127);
}

/** Start index of the grapheme immediately BEFORE `c` (0 at the start; snaps into a cluster). */
function graphemeBefore(v: string, c: number): number {
  let prev = 0;
  for (const seg of GRAPHEMES.segment(v)) {
    if (seg.index >= c) break;
    prev = seg.index;
  }
  return prev;
}

function graphemeAfter(v: string, c: number): number {
  for (const seg of GRAPHEMES.segment(v)) {
    const end = seg.index + seg.segment.length;
    if (end > c) return end;
  }
  return v.length;
}

/** Nobody types so many signs between two looks at the keyboard: some terminals give a paste without a mark, as one piece. */
const TYPED_AT_ONCE = 12;

/**
 * I5 — the insertable text when `input` is a PASTE chunk. Ink coalesces a paste into ONE `useInput`
 * call carrying the whole text, so without this a multi-line paste hits the control-char filter in
 * {@link isPrintable} and silently vanishes (and a chunk-leading `\r` could submit early). A chunk
 * qualifies when it's multi-char and, after stripping bracketed-paste markers (terminals/tmux with
 * mode 2004 enabled globally), contains newlines/tabs but no other control bytes. Plain printable
 * runs return `undefined` — they use the standard insert path. CRLF/CR normalize to `\n`.
 */
export function pasteChunkText(input: string): string | undefined {
  if (input.length < 2) return undefined;
  const stripped = input.replace(/\x1b?\[20[01]~/g, "");
  if (stripped.length === 0) return undefined;
  const hasBadControl = [...stripped].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") || code === 0x7f;
  });
  if (hasBadControl) return undefined;
  if (!/[\r\n\t]/.test(stripped)) return undefined;
  return stripped.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
function clampCursor(v: string, c: number | undefined): number {
  return Math.max(0, Math.min(v.length, c ?? v.length));
}

/** The Delete key as terminals send it, with or without Ctrl, Alt or Shift. */
const DELETE_KEY = /^\u001b{1,2}\[3(?:;[\d:]+)?[~$^]$/u;

/** The minimal slice of Ink's `Key` that the reducer reads. Keeps the reducer testable in isolation. */
export interface ComposerKey {
  readonly return: boolean;
  readonly shift: boolean;
  readonly backspace: boolean;
  readonly delete: boolean;
  /** The Delete key itself. `delete` is set for it too, as for Backspace. */
  readonly forwardDelete?: boolean;
  readonly upArrow: boolean;
  readonly downArrow: boolean;
  readonly leftArrow: boolean;
  readonly rightArrow: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly tab: boolean;
  readonly escape: boolean;
  /** Home (Ink names every common encoding: `ESC[H`, `ESC OH`, `ESC[1~`, `ESC[7~`). Optional: older callers omit it. */
  readonly home?: boolean;
  /** End (`ESC[F`, `ESC OF`, `ESC[4~`, `ESC[8~`). */
  readonly end?: boolean;
  /** Kitty protocol Super/Cmd modifier (must never fall through to printable text insertion). */
  readonly super?: boolean;
  /** Kitty protocol Hyper modifier (must never fall through to printable text insertion). */
  readonly hyper?: boolean;
  /** Kitty protocol key event type (`release` events must never fire edits or submits). */
  readonly eventType?: "press" | "repeat" | "release";
}

export interface ComposerState {
  readonly value: string;
  /**
   * Cursor into `history`, counted from the END (0 = no history selected / live edit,
   * 1 = most-recent entry, 2 = the one before, …). Bounded by `history.length`.
   */
  readonly historyIndex: number;
  /** Cursor index into `value` (0..length). Omitted ⇒ treated as end-of-value (back-compat). */
  readonly cursor?: number;
  /**
   * W5-01 — the draft the user was WRITING when they reached for history, parked while an older entry
   * borrows the line.
   *
   * History recall overwrites the composer, so without somewhere to park it the half-written thought
   * is destroyed the moment ↑ is pressed — and ↓ back past the newest entry used to hard-code the
   * empty string, so the way back was a blank line rather than the sentence. Measured on the real TUI
   * through the PTY harness: typing `half-written thought I still want`, ↑, ↓ left an EMPTY composer.
   * Every shell the operator already knows (readline, zsh, fish) gives that line back, and so does
   * every reference agent CLI, so its loss reads as the terminal eating input.
   *
   * Omitted ⇒ nothing parked (a fresh prompt, or a draft the user has since edited), and ↓ past the
   * newest entry clears the line exactly as before.
   */
  readonly draft?: string;
}

/**
 * The key shape the composer's handler reads. Ink's `Key` is structurally wider (kitty-protocol
 * modifiers etc.); this is the slice the body actually touches, which lets the decoder synthesize
 * keys for the events it resolves (a paste carries no modifiers; a coalesced submit is a Return).
 */
export type InputKey = ComposerKey & Record<string, unknown>;

/** No modifier at all — what a paste or a decoded text run arrives with. */
const PLAIN_KEY: InputKey = {
  return: false, shift: false, backspace: false, delete: false,
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  ctrl: false, meta: false, tab: false, escape: false
};
/** A synthesized Return, used when the terminal coalesced Enter into the text chunk. */
const RETURN_KEY: InputKey = { ...PLAIN_KEY, return: true };
/** A synthesized Backspace, for one typed into a text chunk ({@link typedKeys}). */
const ERASE_KEY: InputKey = { ...PLAIN_KEY, backspace: true };
/** Ctrl held, for a line key such as Ctrl-U typed into a text chunk ({@link typedKeys}). */
const CTRL_KEY: InputKey = { ...PLAIN_KEY, ctrl: true };

/** Backspace, and Ctrl with A, E, K, U, W or Y: the keys that move in the line or change it, by the byte each sends. */
const LINE_KEY = /([\b\x7f\x01\x05\x0b\x15\x17\x19])/u;

/**
 * The keys of a typed chunk that carries Backspace or another key for the line, in order (pure), or undefined when the
 * chunk is to be read whole: no such key in it, an escape sequence or a paste marker, or a line break before its end (a
 * paste from a terminal that does not bracket it, where the bytes are content). What is typed while the chat starts, or
 * on a slow link, arrives like this.
 */
export function typedKeys(chunk: string): readonly { readonly input: string; readonly key: InputKey }[] | undefined {
  const sent = chunk.endsWith("\r");
  const typed = sent ? chunk.slice(0, -1) : chunk;
  if (chunk.length < 2 || !regExpTest(LINE_KEY, typed) || /[\r\n\x1b]/u.test(typed) || carriesPasteMarker(typed)) return undefined;
  const keys = typed.split(LINE_KEY).filter((part) => part.length > 0).map((part) => {
    if (!regExpTest(LINE_KEY, part)) return { input: part, key: PLAIN_KEY };
    if (part === "\b" || part === "\x7f") return { input: "", key: ERASE_KEY };
    return { input: String.fromCharCode(part.charCodeAt(0) + 0x60), key: CTRL_KEY }; // \x15 is Ctrl-U
  });
  return sent ? [...keys, { input: "\r", key: RETURN_KEY }] : keys;
}

/** A synthesized Tab, for a Tab a fast typist's terminal delivered inside a text chunk (`/mo⇥`). */
const TAB_KEY: InputKey = { ...PLAIN_KEY, tab: true };
/** Shift+Return — CSI / ESC-CR newline sequences decode to this so they never submit or type CSI. */
const NEWLINE_KEY: InputKey = { ...PLAIN_KEY, return: true, shift: true };

/**
 * The command needs something after its name before it can do its job — a required argument, or a value
 * list the composer offers next (`/effort`, `/theme`). Enter on such a row fills `/name ` and opens that
 * step rather than running the command bare. Run-time lists (`/model` ids) do not count: `/model` bare
 * opens the full picker, which is what Enter should do.
 */
function slashCommandWantsArgument(entry: SlashMenuEntry): boolean {
  return !slashOpensACard(entry) && (slashCommandRequiresArgument(entry) || slashArgChoices(entry.name).length > 0);
}

/** A printable run is any non-empty input that isn't an escape/control sequence. */
function isPrintable(input: string): boolean {
  if (input.length === 0) {
    return false;
  }
  // Reject C0 controls and the lone DEL byte (backspace arrives as \x7f on many terminals).
  return ![...input].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

/**
 * Pure key-handling for the composer. Given the current editable state and a keypress, returns the
 * next state (and a `submit` payload when Return commits the line). This is the unit-tested core; the
 * component is a thin shell that wires `useInput` + callbacks to this function.
 *
 * Semantics:
 *  - printable chars → appended to value
 *  - paste chunks (multi-char with newlines/tabs) → inserted verbatim at the cursor (I5)
 *  - Backspace/Delete → remove the grapheme before the cursor (I11)
 *  - Return → newline when `key.shift` OR value ends with a backslash; otherwise submit + clear
 *  - Up/Down → move between the rows of the draft; on the first/last row, cycle `history`
 *  - Ctrl+U → clear the line
 * Any edit resets the history cursor so the next Up starts from the newest entry again.
 */
export function applyComposerKey(
  state: ComposerState,
  input: string,
  key: ComposerKey,
  history: readonly string[],
  commands: readonly string[] = [],
  options: {
    readonly collapsePastes?: boolean;
    readonly isCommand?: (name: string) => boolean;
    readonly forcePaste?: boolean;
    readonly newlineBinding?: KeyBindingSpec;
    readonly submitBinding?: KeyBindingSpec;
    /** The cells of one row of the box, which Up and Down go by; without it a line is one row. */
    readonly rowWidth?: number;
  } = {}
): ComposerKeyResult {
  const result = applyComposerKeyStep(state, input, key, history, commands, options);
  // W5-01 — carry the parked draft across every key that is not itself a history move. Doing it here,
  // once, rather than at each of the reducer's ~25 return sites is what makes the parking survive the
  // keys a user actually presses while a recalled entry is on the line (←/→, ⌃A, ⌃E, Esc): those
  // return early, and a stash threaded by hand would have been dropped by the first of them, putting
  // the draft-eating behaviour right back for anyone who did more than press ↑ and ↓ in a row.
  //
  // The stash is deliberately NOT carried once `historyIndex` is back to 0 — that means either the
  // draft was just restored, or the user edited the recalled line and now owns it.
  if (result.draft !== undefined || result.historyIndex === 0 || state.draft === undefined) {
    return result;
  }
  return { ...result, draft: state.draft };
}

function applyComposerKeyStep(
  state: ComposerState,
  input: string,
  key: ComposerKey,
  history: readonly string[],
  commands: readonly string[] = [],
  options: {
    /**
     * W1-13 — collapse big pastes into atomic tokens. OPT-IN (the shell enables it only when an
     * `onPasteCollapsed` listener exists): without a ledger listener the payload would be dropped
     * and the token's "sent in full" would be a lie, so the fail-safe default inserts verbatim.
     */
    readonly collapsePastes?: boolean;
    /** Whether a name such as `/plan` is a command: a big paste that starts with one keeps the name in the draft. */
    readonly isCommand?: (name: string) => boolean;
    /**
     * T2 — the terminal PROVED this input is pasted content (it arrived between bracketed-paste
     * markers), so insert it verbatim without consulting {@link pasteChunkText}. That heuristic can
     * only see one chunk at a time and cannot recognise a single-line paste at all, which is how a
     * pasted prompt used to reach the model as the bare marker `[201~`.
     */
    readonly forcePaste?: boolean;
    readonly newlineBinding?: KeyBindingSpec;
    readonly submitBinding?: KeyBindingSpec;
    /** The cells of one row of the box, which Up and Down go by; without it a line is one row. */
    readonly rowWidth?: number;
  } = {}
): ComposerKeyResult {
  const { value, historyIndex } = state;
  const inserted = (text: string): PasteInsert => {
    const quoted = continueBlockquotePaste(text, value, clampCursor(value, state.cursor));
    return options.collapsePastes === true
      ? pasteInsert(quoted, value, options.isCommand ?? ((name) => commands.includes(name)))
      : { text: quoted };
  };
  const newlineBinding = options.newlineBinding ?? DEFAULT_NEWLINE_BINDING;
  const submitBinding = options.submitBinding ?? DEFAULT_SUBMIT_BINDING;
  const rowWidth = options.rowWidth !== undefined && options.rowWidth > 0 ? options.rowWidth : Infinity;
  const cursor = clampCursor(value, state.cursor);
  const keep: ComposerKeyResult = { value, historyIndex, cursor };

  if (key.eventType === "release" || isKittyKeyReleaseSequence(input)) {
    return keep;
  }

  // Tab: complete a slash command (longest common prefix, or the unique match + space). Shift+Tab is NOT
  // completion — it's the global permission-mode cycle (Phase W), so let it fall through to App's handler.
  if (key.tab && !key.shift) {
    if (value.startsWith("/") && !/\s/.test(value)) {
      const completed = completeSlash(value, commands).value;
      return { value: completed, historyIndex: 0, cursor: completed.length };
    }
    return keep;
  }

  // I5 — paste chunks insert verbatim at the cursor (see pasteChunkText). Checked before the key
  // handlers below: a paste carries no key flags, and this keeps a `\r`-bearing chunk away from the
  // Return path entirely. W1-13 — a BIG paste collapses to one atomic token instead; the payload
  // rides in `collapsedPaste` for App's submit-time expansion.
  if (!key.ctrl && !key.meta) {
    const pasted = options.forcePaste === true ? input : pasteChunkText(input);
    if (pasted !== undefined) {
      const { text: insert, paste: collapsed } = inserted(pasted);
      const next = value.slice(0, cursor) + insert + value.slice(cursor);
      const result: ComposerKeyResult = { value: next, historyIndex: 0, cursor: cursor + insert.length };
      return collapsed !== undefined ? { ...result, collapsedPaste: collapsed } : result;
    }
  }

  // Home / End: the line's start / end, like ⌃A / ⌃E; with Ctrl, the whole draft's. Checked before the
  // ⌃U branch below — Ctrl+Home arrives with an empty `input` and `ctrl` set, which that branch reads
  // as ⌃U and used to DELETE the line. (flow-kill-yank-undo: Home and End were ignored, so text meant
  // for the end of the line was typed wherever the cursor happened to be.)
  if (key.home === true) { return { value, historyIndex, cursor: key.ctrl ? 0 : lineStart(value, cursor) }; }
  if (key.end === true) { return { value, historyIndex, cursor: key.ctrl ? value.length : lineEnd(value, cursor) }; }
  // Readline cursor/edit keys (cursor-aware).
  if (key.ctrl && input === "a") { return { value, historyIndex, cursor: lineStart(value, cursor) }; }
  if (key.ctrl && input === "e") { return { value, historyIndex, cursor: lineEnd(value, cursor) }; }
  // Cmd+← and Cmd+→ on a Mac: asked before the words, for one of their codes looks like Option as well.
  if (isRowStartChord(key)) { return { value, historyIndex, cursor: lineStart(value, cursor) }; }
  if (isRowEndChord(key)) { return { value, historyIndex, cursor: lineEnd(value, cursor) }; }
  // Word motion: ⌃←/⌃→, ⌥←/⌥→, and the ⌥B/⌥F macOS terminals send for Option+arrows. These used to
  // move ONE character (or nothing, for ⌥B/⌥F), unlike every shell and editor the operator knows.
  if (isWordLeftChord(input, key)) { return { value, historyIndex, cursor: wordLeft(value, cursor) }; }
  if (isWordRightChord(input, key)) { return { value, historyIndex, cursor: wordRight(value, cursor) }; }
  // Delete erases what stands after the cursor: one character, one paste token, or with Ctrl or Alt one word.
  // Before the ⌃U branch below, which Ctrl+Delete would match.
  if (key.forwardDelete === true) {
    const byWord = key.ctrl || key.meta;
    const end = byWord ? wordRight(value, cursor) : placeholderSpanAfter(value, cursor)?.end ?? graphemeAfter(value, cursor);
    if (end <= cursor) { return keep; }
    const next: ComposerKeyResult = { value: value.slice(0, cursor) + value.slice(end), historyIndex: 0, cursor };
    return byWord ? { ...next, killed: value.slice(cursor, end) } : next;
  }
  // ⌃W and ⌥⌫ delete the word before the cursor. A paste token counts as ONE word: cutting it in
  // half left a fragment the submit-time expansion could not match, so the payload was dropped.
  if ((key.ctrl && input === "w") || isWordDeleteChord(key)) {
    const ws = wordLeft(value, cursor);
    const killed = value.slice(ws, cursor); // W4-06 — the cut word feeds the kill ring
    const next: ComposerKeyResult = { value: value.slice(0, ws) + value.slice(cursor), historyIndex: 0, cursor: ws };
    return killed.length > 0 ? { ...next, killed } : next;
  }
  if (key.ctrl && input === "k") {
    const le = lineEnd(value, cursor);
    const killed = value.slice(cursor, le); // W4-06 — the cut tail feeds the kill ring
    const next: ComposerKeyResult = { value: value.slice(0, cursor) + value.slice(le), historyIndex: 0, cursor };
    return killed.length > 0 ? { ...next, killed } : next;
  }
  // Ctrl+D deletes the grapheme (or paste token) under the cursor. On an empty draft the component reports EOF.
  if (key.ctrl && !key.meta && input === "d") {
    if (cursor >= value.length) { return keep; }
    const end = placeholderSpanAfter(value, cursor)?.end ?? graphemeSpanAt(value, cursor).end;
    return { value: value.slice(0, cursor) + value.slice(end), historyIndex: 0, cursor };
  }

  // Ctrl+U: delete from line-start to the cursor (clears the line when the cursor is at the end).
  if (key.ctrl && (input === "u" || input === "")) {
    const ls = lineStart(value, cursor);
    const killed = value.slice(ls, cursor); // W4-06 — the cut head feeds the kill ring
    const next: ComposerKeyResult = { value: value.slice(0, ls) + value.slice(cursor), historyIndex: 0, cursor: ls };
    return killed.length > 0 ? { ...next, killed } : next;
  }

  // K1 — the active newline binding wins before the submit binding, so users can make Enter newline
  // and Ctrl-Enter submit without a terminal-specific workaround.
  const slashEnter = slashEnterOverridesNewline(newlineBinding, input, key, value);
  if (!slashEnter && bindingMatches(newlineBinding, input, key)) {
    const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + 1 };
  }
  if ((slashEnter || bindingMatches(submitBinding, input, key)) && !(
    key.return && value.slice(0, cursor).endsWith("\\")
  )) {
    return { value: "", historyIndex: 0, cursor: 0, submit: value };
  }

  // Ctrl+J remains a transport-level newline alias: legacy terminals deliver raw LF (`\n`, caught in
  // `useInput` below), while Kitty keyboard mode sends CSI-u `106;5u` (`input: "j", key.ctrl: true`).
  if (key.ctrl && !key.meta && !key.shift && input.toLowerCase() === "j") {
    const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + 1 };
  }

  // xterm modifyOtherKeys / kitty CSI for Shift+Enter or Alt+Enter. Ink strips ESC, so the chunk is
  // often `[27;2;13~` / `[13;2u` with NO return/shift flags — without this it types as literal text.
  if (isComposerNewlineSequence(input)) {
    const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + 1 };
  }

  // Return: newline vs. submit. Newline on Shift+Return OR Option/Alt+Return OR a trailing backslash.
  // CRITICAL (2026-07-14): most terminals do NOT send a distinguishable Shift+Enter — it arrives byte-
  // identical to plain Enter — so `key.shift` alone silently failed and the draft submitted instead of
  // newlining (owner report: "newline didn't work"). Option/Alt+Enter (`key.meta`, an ESC+CR sequence)
  // IS distinguishable across iTerm2/Terminal.app/most emulators, so it's the reliable newline key.
  if (key.return) {
    if (key.shift || key.meta) {
      const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
      return { value: next, historyIndex: 0, cursor: cursor + 1 };
    }
    // The line break takes the place of the backslash: it asked for the break and is no part of the message.
    if (value.slice(0, cursor).endsWith("\\")) {
      return { value: `${value.slice(0, cursor - 1)}\n${value.slice(cursor)}`, historyIndex: 0, cursor };
    }
    return { value: "", historyIndex: 0, cursor: 0, submit: value };
  }

  // Erase the char BEFORE the cursor. Both `backspace` AND `delete` map here on purpose: Ink 6 reports the
  // physical Backspace key (which sends DEL / `\x7f` on macOS + most terminals) as `key.delete`, and only
  // ctrl-h (`\x08`) as `key.backspace`. The Delete key was handled above, by `key.forwardDelete`.
  // (Still cursor-aware: deletes wherever the cursor sits, not just the last char.)
  if (key.backspace || key.delete) {
    if (cursor === 0) { return keep; }
    // W1-13 — a paste token deletes as ONE unit (its payload text was never in the draft).
    const tokenSpan = placeholderSpanBefore(value, cursor);
    if (tokenSpan !== undefined) {
      return { value: value.slice(0, tokenSpan.start) + value.slice(tokenSpan.end), historyIndex: 0, cursor: tokenSpan.start };
    }
    const start = graphemeBefore(value, cursor);
    return { value: value.slice(0, start) + value.slice(cursor), historyIndex: 0, cursor: start };
  }

  // Left/Right move the cursor within the value (I11: by grapheme, so emoji/flags are one step;
  // W1-13: a paste token is one step too — the cursor never lands inside it).
  if (key.leftArrow) {
    const tokenSpan = placeholderSpanBefore(value, cursor);
    return { value, historyIndex, cursor: tokenSpan !== undefined ? tokenSpan.start : moveBidiCursor(value, cursor, -1) };
  }
  if (key.rightArrow) {
    const tokenSpan = placeholderSpanAfter(value, cursor);
    return { value, historyIndex, cursor: tokenSpan !== undefined ? tokenSpan.end : moveBidiCursor(value, cursor, 1) };
  }

  // Multiline first, history second — including a RECALLED multiline history entry. ↑ used to
  // always load older history, which wiped the draft the operator was still editing (Option/Alt+Enter
  // then ↑ to fix the previous line) AND jumped off a recalled multi-line prompt before they could
  // move between its lines. While the cursor is not on the first/last ROW of the box, ↑/↓ keep the
  // text and move; only the first row's ↑ and the last row's ↓ walk the history list. A long sentence
  // has several rows without a line break in it: ↑ on its last row used to put an older message in its place.
  if (key.upArrow) {
    const above = cursorOneRowUp(value, cursor, rowWidth);
    if (above !== undefined) { return { value, historyIndex, cursor: snapOutOfToken(value, above, -1) }; }
    if (history.length === 0) { return keep; }
    // Already on the oldest entry: nothing older to load, so the cursor stays where it is.
    if (historyIndex >= history.length) { return keep; }
    const nextIndex = Math.min(historyIndex + 1, history.length);
    const entry = history[history.length - nextIndex] ?? value;
    // W5-01 — the FIRST ↑ parks the live draft; later ↑s carry the one already parked.
    const parked = historyIndex === 0 ? value : state.draft;
    return {
      value: entry,
      historyIndex: nextIndex,
      cursor: entry.length,
      ...(parked !== undefined ? { draft: parked } : {})
    };
  }
  if (key.downArrow) {
    const below = cursorOneRowDown(value, cursor, rowWidth);
    if (below !== undefined) { return { value, historyIndex, cursor: snapOutOfToken(value, below, 1) }; }
    if (historyIndex <= 0) { return { value, historyIndex: 0, cursor }; }
    const nextIndex = historyIndex - 1;
    if (nextIndex === 0) {
      // W5-01 — walking back past the newest entry returns to the LIVE line, which is the draft the
      // first ↑ parked. It used to hard-code `""`, so the trip through history destroyed it.
      const restored = state.draft ?? "";
      return { value: restored, historyIndex: 0, cursor: restored.length };
    }
    const entry = history[history.length - nextIndex] ?? value;
    return { value: entry, historyIndex: nextIndex, cursor: entry.length };
  }

  // IME: some terminals deliver a composed CJK/emoji run with `key.meta` set (the compose
  // key rides along). Option+ASCII stays ignored — App owns alt+, / alt+. / alt+↑ — but a
  // non-ASCII printable run with meta is composition, not a chord.
  if (key.meta && !key.ctrl && !key.escape && isPrintable(input) && hasNonAscii(input)) {
    const next = value.slice(0, cursor) + input + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + input.length };
  }

  // Ignore unhandled control/meta combos (Ctrl-C interrupt, Ctrl-X session-picker, Ctrl-P palette, … are
  // owned by App's global handler). Without the `key.ctrl` guard these fell through to `isPrintable` and
  // inserted a stray letter (e.g. Ctrl-C left a "c" in the buffer). The Composer's OWN readline combos
  // (Ctrl-A/E/W/K/U) are handled above, so they're unaffected.
  if (key.escape || key.meta || key.ctrl || key.super || key.hyper) { return keep; }

  // Printable input → insert at the cursor. W1-13 — a huge single-line paste has no newlines/tabs
  // (so it missed pasteChunkText above) and lands here as one multi-char chunk: collapse it too.
  if (isPrintable(input)) {
    const { text: insert, paste: collapsed } = inserted(input);
    const next = value.slice(0, cursor) + insert + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + insert.length, ...(collapsed !== undefined ? { collapsedPaste: collapsed } : {}) };
  }

  return keep;
}

/** Loaded with the first search behind `@`: until then no row has to be compared. */
let matchPaths: typeof import("../../match-paths.js").matchPaths | undefined;

/**
 * Controlled multiline terminal input. Renders a prompt prefix, the current value (prefix on the
 * first line, indented continuations), a muted placeholder when empty, a blinking cursor block, and a
 * muted keybinding hint row underneath.
 */
export const Composer = memo(function Composer({
  theme,
  value: propValue = "",
  draftStore,
  uncontrolledDraft = false,
  onChange,
  onSubmit,
  holdsEnter,
  placeholder = "",
  busy = false,
  motion = DEFAULT_MOTION_LEVEL,
  answeringQuestion = false,
  history = NO_HISTORY,
  olderHistory = 0,
  commands = [],
  commandEntries = [],
  argumentChoices,
  argumentNow,
  unlistedCommandTokens = NO_UNLISTED_COMMAND_TOKENS,
  answersCommand,
  sentToServer,
  listPathEntries,
  findPaths,
  skillMentionNames = [],
  agentMentionNames = [],
  mentionFrecencyScore,
  columns,
  rows,
  isReturned = false,
  kept,
  said,
  isSaidStrongly = false,
  note,
  onHistorySearchActive,
  onMenuActiveChange,
  readClipboard,
  vimEnabled = false,
  mode,
  historySearchBinding = DEFAULT_SEARCH_BINDING,
  clipboardBinding = DEFAULT_CLIPBOARD_BINDING,
  newlineBinding = DEFAULT_NEWLINE_BINDING,
  submitBinding = DEFAULT_SUBMIT_BINDING,
  onPasteCollapsed,
  onPasted,
  onLinesKept,
  pasteLedger,
  onPastesRestored,
  historyPastes,
  onDrawAgain,
  onQuickHelp,
  onEscapeConsumed,
  onBelow,
  isAside = false,
  isForRows,
  isAsked = false,
  onSuspend,
  sendWaitingEnter,
  settleDueEscape, takeWaiting,
  onEndOfInput,
  messageDraft,
  messageDraftNote,
  onMessageDraftReplaced,
  onMessageDraftEdited,
  attachmentsEnabled = true,
  previewInputCost,
  hardwareCursor = false,
  cursorInInputRef,
  clickRef,
  mouseRef,
  onCopySelection,
  copySelectedRef,
  slashArgChoiceOverrides
}: ComposerProps) {
  useSignWidths();
  const useExternalDraft = draftStore !== undefined && uncontrolledDraft;
  const externalValue = useSyncExternalStore(
    useExternalDraft ? draftStore.subscribe : NOOP_SUBSCRIBE,
    useExternalDraft ? draftStore.getPaintedText : EMPTY_STRING_SNAPSHOT,
  );
  const value = useExternalDraft ? externalValue : propValue;
  const lastEditAtRef = useRef(Date.now());
  const prevValueForBlinkRef = useRef(value);
  const wakeCaretRef = useRef<(() => void) | undefined>(undefined);
  if (prevValueForBlinkRef.current !== value) {
    prevValueForBlinkRef.current = value;
    lastEditAtRef.current = Date.now();
    wakeCaretRef.current?.();
  }
  const [historyIndex, setHistoryIndexState] = useState(0);
  const wordsRef = useRef<DOMElement | null>(null);
  /** How wide the rows of the text are drawn now: Up and Down go by them. */
  const rowWidthRef = useRef(Infinity);
  const [cursorOn, setCursorOn] = useLiveState(true);
  const [mouseSel, setMouseSel] = useState<{ readonly from: number; readonly to: number } | undefined>(undefined);
  const mouseSelRef = useRef<{ readonly from: number; readonly to: number } | undefined>(undefined);
  mouseSelRef.current = mouseSel;
  const mousePressRef = useRef<{
    readonly anchorFrom: number;
    readonly anchorTo: number;
    readonly clicks: number;
    readonly col: number;
    readonly row: number;
  } | undefined>(undefined);
  const lastBoxClickRef = useRef<{ readonly at: number; readonly col: number; readonly row: number; readonly clicks: number } | undefined>(undefined);
  const cursorKeptIn = (text: string): number | undefined => (useExternalDraft ? draftStore.cursorIn?.(text) : undefined);
  /** The draft as App and this box write it, at once; undefined for a box whose text comes with the props. */
  const draftNow = (): string | undefined => (useExternalDraft ? draftStore.getPaintedText() : undefined);
  /** What the draft was when this box wrote or took it last. */
  const knownDraft = useRef(draftNow());
  const [cursor, setCursorState] = usePaintedCursor(() => cursorKeptIn(value) ?? value.length, useExternalDraft);
  // Every `useLiveState` below is state a KEYPRESS FOLDS — held ↓ in a dropdown, a burst of query
  // characters, a vim operator — so each keypress must read what the previous one wrote, not what
  // React last painted. The blink and the price are only painted: they are here because an unchanged value draws nothing.
  const [menuSel, setMenuSel, liveMenuSel] = useLiveState(0);
  const [menuTab, setMenuTab, liveMenuTab] = useLiveState(0);
  // OMEGA-QA-041 — whether the user has moved the slash-menu highlight for the CURRENT query.
  // Enter may only run a highlighted row the user actually chose; otherwise it runs what they typed.
  const [, setMenuNavigated, liveMenuNavigated] = useLiveState(false);
  const [menuDismissed, setMenuDismissed, liveMenuDismissed] = useLiveState(false);
  const [slashNoMatchSel, setSlashNoMatchSel, liveSlashNoMatchSel] = useLiveState(0);
  // GATE-TUI-001..004 — did the operator MOVE the highlight on the no-match panel? Enter applies a
  // suggestion only when they did; otherwise it runs what they typed.
  const [, setSlashNoMatchNavigated, liveSlashNoMatchNavigated] = useLiveState(false);
  const [slashArgSel, setSlashArgSel, liveSlashArgSel] = useLiveState(0);
  const [slashArgDismissed, setSlashArgDismissed, liveSlashArgDismissed] = useLiveState(false);
  // Did the user MOVE the value-picker highlight for the current value query? Enter runs the chosen
  // value only then; otherwise it runs what was typed (see `resolveSlashArgEnter`).
  const [, setSlashArgNavigated, liveSlashArgNavigated] = useLiveState(false);
  /** The most rows a list has had since it opened; 0 while none is open, and in a chat that has enough rows above. */
  const markedArg = ({ command, partial }: { readonly command: string; readonly partial: string }, values: Parameters<typeof markedSlashArg>[0]["values"], index: number): number => {
    const taken = markedSlashArg({ command, partial, values, index, navigated: liveSlashArgNavigated(), openSet: argumentChoices?.(command) !== undefined });
    const inUse = taken < 0 && partial.length === 0 ? argumentNow?.(command) : undefined;
    return inUse === undefined ? taken : values.findIndex(({ value }) => value === inUse);
  };
  // The line Enter completed from a part of a value (`/mode f`), not sent yet: Esc takes it back.
  const slashArgFilled = useRef<string | undefined>(undefined);
  const [mentionSel, setMentionSel, liveMentionSel] = useLiveState(0);
  const [mentionDismissed, setMentionDismissed, liveMentionDismissed] = useLiveState(false);
  // The entries of ONE directory. They answer for that directory only: the draft may already name another.
  // A directory that cannot be read, or not in time, has none. Another `dir`, or `undefined`: not read yet.
  const [pathListing, setPathListing, livePathListing] = useLiveState<{ readonly dir: string; readonly start: string; readonly entries: ChatCompletionFolder } | undefined>(undefined);
  /** What the search through the project has found, and for which letters. */
  const [foundPaths, setFoundPaths, liveFoundPaths] = useLiveState<(FoundPaths & { readonly asked: string }) | undefined>(undefined);
  const [inputCostPreview, setInputCostPreview] = useLiveState<ChatInputCostPreview | undefined>(undefined);
  // A one-line footer message about the LAST key (e.g. an empty ⌃V); cleared by the next key.
  const [footerNotice, setFooterNotice] = useState<string | undefined>(undefined);
  // I7 — reverse history search; `undefined` = inactive. While set, the search owns the keyboard.
  const [historySearch, setHistorySearch, liveHistorySearch] = useLiveState<HistorySearchState | undefined>(undefined);
  // A line that holds a paste token is searched by the paste's text too.
  const historySearchText = (entry: string, at: number): string =>
    historyPastes === undefined ? entry : expandPastePlaceholders(entry, historyPastes(at)).text;
  const searchActive = historySearch !== undefined;
  useEffect(() => { onHistorySearchActive?.(searchActive); }, [searchActive, onHistorySearchActive]);
  // K2 — vim modal state (INSERT behaves exactly like the non-vim composer).
  const [vim, setVim, liveVim] = useLiveState<VimState>(VIM_INSERT);
  // Clamp the cursor to the current value (it may have changed via the controlled `value` prop).
  const curCursor = Math.min(cursor, value.length);

  // ── T1 · THE AUTHORITATIVE DRAFT ────────────────────────────────────────────────────────────────
  //
  // The composer is a CONTROLLED component: `value` is App state, and React commits state
  // asynchronously. Every keystroke handler used to derive the next draft from the `value` PROP, so
  // keystrokes arriving inside one commit window all computed from the same stale base and
  // overwrote each other — only the last survived. Ink repaints the whole tree on any state change
  // (see the caret note below), so the threshold was render time: it fell as the transcript, the
  // draft and machine load grew. Measured on a real PTY at 15 keys/s (~180 wpm) with an EMPTY
  // transcript, 30% of a 67-character prompt was lost; the owner's `HARBOR-9 …` arrived as
  // `HAROR-9oy e tain cter anportte fummry w`, and shell arguments were corrupted the same way.
  //
  // The draft therefore lives in a REF that is updated SYNCHRONOUSLY on every keypress, so input
  // integrity no longer depends on render latency. `value`/`cursor`/`historyIndex` state still drive
  // the PAINT (one frame behind at worst, which is invisible); the ref drives the DATA.
  const draftRef = useRef<{
    value: string;
    cursor: number;
    historyIndex: number;
    /** W5-01 — the live draft parked while history recall borrows the line (see {@link ComposerState}). */
    draft: string | undefined;
  }>({ value, cursor, historyIndex: 0, draft: undefined });
  // Cursor/history writes go through these so every existing call site keeps the ref in step with
  // the state it sets — the ref is authoritative, the state is for painting.
  const setCursor = (next: number): void => {
    lastEditAtRef.current = Date.now();
    wakeCaretRef.current?.();
    draftRef.current = { ...draftRef.current, cursor: next };
    setCursorState(next);
  };
  const setHistoryIndex = (next: number): void => {
    draftRef.current = { ...draftRef.current, historyIndex: next };
    setHistoryIndexState(next);
  };

  // EXTERNAL value changes (App: Ctrl-G $EDITOR round-trip, double-Esc rewind, alt+↑ queue pop, the
  // stray input an overlay collected) must be ADOPTED as the draft and park the cursor at the END of
  // the new text; edits this component emitted keep their own cursor (menu/mention applies set
  // precise positions). Telling the two apart is what this list is for: it holds the values we have
  // emitted and App has not echoed back yet, so an incoming `value` that is one of them is our own
  // edit coming home and anything else is App writing the draft.
  //
  // The single "the last change was mine" flag this replaces could not be cleared when a self-edit
  // left App's state where it found it — type a character, change your mind — because React then
  // commits nothing and the effect never runs. The flag stayed set, so App's NEXT write was mistaken
  // for our own echo and dropped: the restored text was on screen while the draft behind it was
  // empty, and the next keystroke replaced what the user could plainly see.
  const emittedRef = useRef<readonly string[]>([]);
  // W4-06 — the Emacs kill ring (`⌃K`/`⌃U`/`⌃W` cut → `⌃Y` yank) and the 200-step undo/redo history
  // live in refs OUTSIDE the controlled value, so a cut yanks after a submit and undo spans the draft.
  const killRing = useRef<KillRing>(createKillRing());
  const editHistory = useRef<ComposerHistory>(createComposerHistory());
  // Set true right before an undo/redo restore so `emitChange` doesn't re-record that restore as a
  // brand-new edit (which would clobber the redo branch and make undo/redo un-cyclable).
  const suppressRecord = useRef(false);
  // A token reads the same for two pastes of one size, so text that leaves the box and comes back (undo, a cut,
  // a trip through history) brings its own payloads. `shownPastes` are those of the draft as it is now.
  const shownPastes = useRef<readonly CollapsedPaste[]>([]);
  const parkedPastes = useRef<readonly CollapsedPaste[]>([]);
  const killedPastes = useRef<readonly CollapsedPaste[]>([]);
  const registerPastes = useRef<readonly CollapsedPaste[]>([]);
  const livePastes = (): readonly CollapsedPaste[] => pasteLedger?.() ?? [];
  const insertAgain = (text: string, pastes: readonly CollapsedPaste[], draft: string): string => {
    const again = renumberPastes(text, pastes, draft);
    for (const paste of again.pastes) { onPasteCollapsed?.(paste); }
    return again.text;
  };
  /** `applyVimKey`, where `p` and `P` put back the pastes that were in the text when it was taken. */
  const applyVim = (state: VimState, text: string, cursor: number, input: string, key: Parameters<typeof applyVimKey>[4]): ReturnType<typeof applyVimKey> => {
    const puts = state.mode !== "insert" && (input === "p" || input === "P") && state.register !== undefined;
    const from: VimState = puts ? { ...state, register: insertAgain(state.register ?? "", registerPastes.current, text) } : state;
    if (puts) { registerPastes.current = pastesIn(from.register ?? "", livePastes()); }
    const action = applyVimKey(from, text, cursor, input, key);
    if ("vim" in action && action.vim.register !== undefined && action.vim.register !== from.register) {
      registerPastes.current = pastesIn(action.vim.register, livePastes());
    }
    return action;
  };
  const emitChange = (next: string): void => {
    // W4-06 — snapshot the state BEFORE every value change so `⌃⇧Z` can walk back through it. This is
    // the single choke point every edit path (reducer, clipboard, menus, vim, yank) flows through.
    // T1 — the snapshot reads the AUTHORITATIVE draft, not the render-lagged prop, so undo walks the
    // edits that actually happened rather than the ones React had painted by then.
    if (suppressRecord.current) {
      suppressRecord.current = false;
    } else {
      editHistory.current = record(editHistory.current, {
        value: draftRef.current.value,
        cursor: draftRef.current.cursor,
        pastes: shownPastes.current
      });
    }
    // T1 — commit to the ref BEFORE handing the value up. The next keystroke may arrive before React
    // has re-rendered, and it must build on this text rather than on whatever the last paint showed.
    // W5-01 — any value change other than a history move ends the parking: the line is the user's
    // again (an applied menu entry, a yank, a vim edit, an undo), so ↓ must not resurrect an older
    // draft over it. The history path re-parks immediately after this call.
    draftRef.current = { ...draftRef.current, value: next, draft: undefined };
    emittedRef.current = [...emittedRef.current, next].slice(-EMITTED_MEMORY);
    onChange(next);
    knownDraft.current = draftNow();
    shownPastes.current = livePastes();
  };
  // The parent wrote the draft: adopt it. W5-01 — an externally written draft also ends any
  // parking: the line no longer belongs to the sentence the user was writing before they reached
  // for history.
  //
  // The text being REPLACED goes onto the undo history first. App writes the draft for Esc-clear,
  // the Esc steer-flush, the $EDITOR round-trip and the rewind, and none of those used to be
  // undoable: an idle Esc on a long draft, or a double-tapped Esc after the flush had put queued
  // follow-ups back in the composer, destroyed the text with no way back. ⌃⇧Z now restores it.
  const adoptExternalDraft = (next: string, at = next.length): void => {
    const replaced = draftRef.current;
    if (replaced.value.length > 0 && replaced.value !== next) {
      editHistory.current = record(editHistory.current, { value: replaced.value, cursor: replaced.cursor, pastes: shownPastes.current });
    }
    shownPastes.current = livePastes();
    draftRef.current = { ...draftRef.current, value: next, draft: undefined };
    emittedRef.current = [];
    knownDraft.current = draftNow();
    setCursor(at);
  };
  // App can write the draft between two keys of one read: Ctrl-C right behind a paste clears a text that React has not
  // drawn yet, and an empty box that stays empty tells nothing. So each key first asks whether the draft is another one.
  const adoptWhatWasWritten = (): void => {
    const now = draftNow();
    if (now !== undefined && now !== knownDraft.current) adoptExternalDraft(now, cursorKeptIn(now));
  };
  // App puts a message that it does not send back while it is submitted. That is the text the box had, so React has no
  // change to tell of, and the next key would find an empty draft.
  const takeBack = (): void => {
    const text = useExternalDraft ? draftStore.getPaintedText() : "";
    if (text !== "" && text !== draftRef.current.value) adoptExternalDraft(text);
  };
  // A LAYOUT effect: it runs inside the commit, so no keypress can land between App's write being
  // painted and the composer adopting it. As a passive effect there was a window — ⌃⇧Z pressed right
  // after an Esc-clear painted could run against the pre-clear draft and undo the wrong step.
  useLayoutEffect(() => {
    const echoed = emittedRef.current.lastIndexOf(value);
    if (echoed >= 0) {
      // Our own edit, now painted. Drop it and everything older; anything still listed is an
      // emission React coalesced away, which App may yet echo.
      emittedRef.current = emittedRef.current.slice(echoed + 1);
      return;
    }
    // Our own edits are already in the ref and must NOT be clobbered by a lagging render of an
    // older value — hence the list rather than a bare compare.
    // A box that takes the place of another one with the same text (the first screen's) keeps the cursor of that one.
    adoptExternalDraft(value, cursorKeptIn(value));
  }, [value]);
  const follow = useExternalDraft ? draftStore.follow : undefined;
  useLayoutEffect(() => {
    follow?.(() => ({ text: draftRef.current.value, cursor: draftRef.current.cursor }));
  }, [follow]);
  // F2 — App hands a line back together with `messageDraft`. When that lands in the same batch as
  // the composer's own submit-clear, React sees the draft prop UNCHANGED (it is the text that was
  // just submitted), the effect above never runs, and the text is on screen but not in the draft.
  const isMessageBack = onMessageDraftReplaced !== undefined;
  /** When the message came back: the Enter that answered the question before, held or pressed twice, does not send it. */
  const returnedAt = useRef(0);
  useLayoutEffect(() => {
    if (isMessageBack) returnedAt.current = Date.now();
  }, [isMessageBack, messageDraft]);
  useEffect(() => {
    if (messageDraft !== undefined && value === messageDraft && draftRef.current.value !== messageDraft) {
      adoptExternalDraft(messageDraft);
    }
  }, [messageDraft]);

  // I4 `@`-mention completion. Detect the active `@…` token at the CURSOR (not end-of-value, so a mid-line
  // mention works after the I8 cursor moves). The directory is the fetch key; the base is filtered in-memory.
  const mentionAt = (text: string, cursor: number): ReturnType<typeof activeMentionToken> =>
    (listPathEntries !== undefined || skillMentionNames.length > 0 || agentMentionNames.length > 0) && text.includes("@")
      ? activeMentionToken(text.slice(0, cursor))
      : undefined;
  const mention = mentionAt(value, curCursor);
  const mentionDir = mention !== undefined && mention.completable
    ? splitMentionPath(mention.path).dir
    : undefined;
  /**
   * With which start of a name its folder is still to be asked for; undefined when what is there answers for `active`. A folder is read
   * whole. Only one that was cut is asked for the typed letters, and for other ones when they do not begin so any more.
   */
  const startToAsk = (active: ReturnType<typeof activeMentionToken>, listing: typeof pathListing): string | undefined => {
    if (active?.completable !== true) { return undefined; }
    const { dir, base } = splitMentionPath(active.path);
    if (listing?.dir !== dir) { return ""; }
    return base.startsWith(listing.start) && (listing.entries.isCut !== true || base === listing.start) ? undefined : base;
  };
  const askStart = startToAsk(mention, pathListing);
  /** The newest question for a folder: only its answer counts. */
  const folderAsked = useRef<object | undefined>(undefined);

  // The rest of the project is searched beside the folder, and nothing waits for it: the rows come when they are there.
  const searched = findPaths === undefined ? undefined : searchedPath(mention);
  useEffect(() => {
    if (findPaths === undefined || searched === undefined) return;
    let cancelled = false;
    const search = async (): Promise<void> => {
      for (let complete = false; !complete && !cancelled; ) {
        matchPaths ??= (await import("../../match-paths.js")).matchPaths;
        const found = await findPaths(searched);
        complete = found.complete;
        if (!cancelled) setFoundPaths({ ...found, asked: searched });
      }
    };
    void search().catch(() => undefined);
    return () => { cancelled = true; };
  }, [findPaths, searched]);

  // Fetch the directory listing ONCE per directory; typing within the same dir filters the cached entries in-memory
  // rather than re-listing on every keystroke. Only a folder that was cut is asked again (`startToAsk`).
  useEffect(() => {
    if (listPathEntries === undefined || mentionDir === undefined) {
      folderAsked.current = undefined;
      setPathListing(undefined);
      return;
    }
    if (askStart === undefined) { return; }
    const asked = {};
    folderAsked.current = asked;
    let answered = false;
    const listed = (entries: ChatCompletionFolder): void => {
      const { value, cursor } = draftRef.current;
      const base = splitMentionPath(mentionAt(value, cursor)?.path ?? "").base;
      if (folderAsked.current === asked && base.startsWith(askStart)) { setPathListing({ dir: mentionDir, start: askStart, entries }); }
    };
    /** No answer: the folder counts as empty, but of one that was cut the rows that are there stay. */
    const nothing = (): void => {
      const known = livePathListing();
      listed(known?.dir === mentionDir ? known.entries : []);
    };
    // A late answer still fills the list; only the wait for it is over.
    // A late answer still fills the list; only the wait for it is over.
    const giveUp = setTimeout(() => { if (!answered) { nothing(); } }, MENTION_READ_LIMIT_MS);
    const over = (): void => { answered = true; clearTimeout(giveUp); };
    void listPathEntries(mentionDir, ...(askStart === "" ? [] : [askStart])).then((entries) => { over(); listed(entries); }, () => { over(); nothing(); });
  }, [listPathEntries, mentionDir, askStart]);
  useEffect(() => () => { folderAsked.current = undefined; }, []);

  useEffect(() => {
    if (previewInputCost === undefined || value.trim().length === 0 || (!value.includes("@") && !/^\/load(?:\s|$)/u.test(value.trim()))) {
      setInputCostPreview(undefined);
      return;
    }
    let cancelled = false;
    void previewInputCost(value)
      .then((preview) => { if (!cancelled) setInputCostPreview(preview); })
      .catch(() => { if (!cancelled) setInputCostPreview(undefined); });
    return () => { cancelled = true; };
  }, [previewInputCost, value]);

  // Blink the cursor block ~every 500ms — but ONLY while there is something to point AT, and only
  // for a bounded window after the last edit.
  //
  // WOW-7. Ink repaints the WHOLE tree on any state change, so this 2 Hz toggle was a ~12 KB frame
  // twice a second for the entire life of the session. Measured on an idle prompt (120x40, real PTY,
  // 20 s window after a 45 s settle): Omega 2,540 B/s and 4.3 writes/s, versus 0 B/s for Codex CLI,
  // kimi-code and Hermes. An agent left open in a tmux pane or over SSH was pushing ~9 MB/hour and
  // keeping the process off idle to animate a block on an EMPTY input.
  //
  // A blinking caret exists to say "your text goes here". With an empty composer the placeholder
  // already says that, so the caret rests: no timer, no repaint, a steady block. The moment there is
  // a draft to locate, the blink is back exactly as before. `value.length === 0` is the whole
  // condition, so the interval is re-armed by React the instant the first character lands.
  //
  // The same leak by another name is a HELD draft: typed, never sent, the operator walks away, and
  // the 2 Hz blink repaints the tree for hours. So the blink also RESTS — the interval self-clears
  // after {@link COMPOSER_BLINK_REST_AFTER_MS} without an edit and the caret holds VISIBLE (never
  // hidden — a resting caret must not read as lost focus). Keying this effect on `value` re-arms
  // the window on every keystroke, so the blink never freezes mid-composition, only mid-abandonment.
  // Where the terminal shows its own cursor nothing blinks here, and the redraw has another use: a frame of an answer that comes in hides
  // that cursor, and only a drawing of this box brings it back.
  const blinking = value.length > 0 && (motion !== "off" || hardwareCursor === true);
  const blinkRestedRef = useRef(false);
  const [blinkEpoch, setBlinkEpoch] = useState(0);
  const prevBlinkEditRef = useRef<{ value: string; cursor: number }>({ value, cursor: curCursor });
  if (prevBlinkEditRef.current.value !== value || prevBlinkEditRef.current.cursor !== curCursor) {
    prevBlinkEditRef.current = { value, cursor: curCursor };
    lastEditAtRef.current = Date.now();
    if (blinkRestedRef.current) {
      blinkRestedRef.current = false;
      setBlinkEpoch((epoch) => epoch + 1);
    }
  }
  useEffect(() => {
    if (!blinking) {
      blinkRestedRef.current = false;
      setCursorOn(true); // rest VISIBLE — an empty prompt must never look like it lost focus
      return;
    }
    blinkRestedRef.current = false;
    setCursorOn(true);
    const timer = setInterval(() => {
      const idleMs = Date.now() - lastEditAtRef.current;
      if (idleMs >= COMPOSER_BLINK_REST_AFTER_MS) {
        clearInterval(timer);
        blinkRestedRef.current = true;
        setCursorOn(true); // rest VISIBLE — same steady block the empty composer holds
        return;
      }
      if (idleMs < 450) {
        setCursorOn(true); // stay solid while actively typing — zero blink churn per keystroke
        return;
      }
      setCursorOn((on) => !on);
    }, 500);
    timer.unref?.();
    return () => {
      clearInterval(timer);
    };
  }, [blinking, blinkEpoch]);

  // F15 — every name and alias the composer knows, alias stubs included (the menu never lists those), and the
  // registered names no list offers (`unlistedCommandTokens`, OT-FIX-TUI-1-d).
  const knownCommandTokens = useMemo(() => {
    const tokens = new Set<string>();
    for (const entry of commandEntries) {
      tokens.add(entry.name.toLowerCase());
      for (const alias of entry.aliases ?? []) { tokens.add(alias.toLowerCase()); }
    }
    for (const name of commands) { tokens.add(name.toLowerCase()); }
    for (const name of unlistedCommandTokens) { tokens.add(name.toLowerCase()); }
    return tokens;
  }, [commandEntries, commands, unlistedCommandTokens]);
  // A name typed in full is never half of another one, also when only the session knows it.
  const knownCommands = useMemo(() => ({ has: (token: string) => knownCommandTokens.has(token) || answersCommand?.(token) === true }), [knownCommandTokens, answersCommand]);

  // Recent use of each command, read from the composer's own history: ties in the menu go to what the
  // user actually runs, and bare "/" lists those first. Empty history ⇒ the catalog's order.
  const recency = useMemo(() => slashRecency(history), [history]);
  const up = useMemo(() => upLines(history, olderHistory), [history, olderHistory]);

  // Slash cards: which one is open and what it lists, as a pure function of the draft and of what the
  // user did to the menu (see slash-menu-state.ts). The key handler recomputes it from the LIVE draft.
  // The model-aware `/effort` and `/fast` menus (slashArgChoiceOverrides) win for their commands; every other
  // command asks the run-time source (`/model` ids). Only `argumentChoices` makes a list open (see openSet).
  const argSources = slashArgSourcesWithOverrides(slashArgChoiceOverrides, argumentChoices);
  const slashInputs = (draft: string, dismissed: boolean, argDismissed: boolean, tab: number) => ({
    value: draft,
    tab: SLASH_MENU_ALL_TABS[tab]!.id,
    commandEntries,
    knownCommandTokens: sentToServer === undefined ? knownCommands : { has: (token: string) => !sentToServer(token) && knownCommands.has(token) },
    recency,
    ...(argSources !== undefined ? { argumentChoices: argSources } : {}),
    menuDismissed: dismissed,
    slashArgDismissed: argDismissed
  });
  const painted = useMemo(
    () => computeSlashMenus(slashInputs(value, menuDismissed, slashArgDismissed, menuTab)),
    [value, menuTab, commandEntries, knownCommands, recency, argSources, menuDismissed, slashArgDismissed]
  );
  // The handler's copy: one recompute per keystroke at most, reused while the draft and flags are unchanged.
  const liveMenusCache = useRef<{ readonly key: readonly unknown[]; readonly menus: SlashMenus } | undefined>(undefined);
  const liveSlashMenus = (): SlashMenus => {
    const key = [draftRef.current.value, liveMenuDismissed(), liveSlashArgDismissed(), liveMenuTab(), commandEntries, knownCommands, recency, argSources];
    const cached = liveMenusCache.current;
    if (cached !== undefined && cached.key.length === key.length && cached.key.every((part, index) => part === key[index])) {
      return cached.menus;
    }
    const menus = computeSlashMenus(slashInputs(key[0] as string, key[1] as boolean, key[2] as boolean, key[3] as number));
    liveMenusCache.current = { key, menus };
    return menus;
  };
  const {
    menuMatches,
    slashNoMatchToken,
    slashNoMatchSuggestions,
    slashArg,
    slashArgMatches,
    slashOpen,
    slashArgOpen
  } = painted;
  const menuIndex = Math.min(menuSel, Math.max(0, menuMatches.length - 1));
  const slashNoMatchIndex = Math.min(slashNoMatchSel, Math.max(0, slashNoMatchSuggestions.length - 1));
  const slashArgIndex = Math.min(slashArgSel, Math.max(0, slashArgMatches.length - 1));

  // Mention dropdown: file paths from the cached directory listing plus active learned skills.
  // The key handler asks again for the live draft: Enter can come before the list for it is drawn.
  const folderRowsFor = (active: NonNullable<typeof mention>, listing: typeof pathListing): readonly string[] =>
    completeMentionPathEntries(active, listing !== undefined && active.completable && splitMentionPath(active.path).dir === listing.dir
      ? listing.entries
      : [])[0];
  const unifiedMentionItemsFor = (active: typeof mention, dismissed: boolean, text: string, cursor: number, listing: typeof pathListing): readonly UnifiedMentionItem[] => {
    if (active === undefined || dismissed) { return []; }
    const asked = findPaths === undefined ? undefined : searchedPath(active);
    const foundPaths = liveFoundPaths();
    const found = asked === undefined || foundPaths === undefined ? []
      : foundPaths.asked === asked ? foundPaths.entries
      : matchPaths!(foundPaths.entries.map((entry) => ({ ...entry, path: entry.name })), asked, foundPaths.entries.length);
    const skills = completeSkillMentions(text.slice(0, cursor), skillMentionNames)[0];
    const agents = agentMentionNames.length > 0 ? completeSkillMentions(text.slice(0, cursor), agentMentionNames)[0] : [];
    return unifiedMentionItems({
      mention: active,
      listing,
      found,
      skills,
      agents,
      ...(mentionFrecencyScore !== undefined ? { frecencyScore: mentionFrecencyScore } : {}),
    });
  };
  const mentionMatchesFor = (active: typeof mention, dismissed: boolean, text: string, cursor: number, listing: typeof pathListing): MentionRows => {
    const items = unifiedMentionItemsFor(active, dismissed, text, cursor, listing);
    const rows = items.map((item) => item.candidate) as string[] & { offers?: number };
    const firstOffered = items.findIndex((item) => item.isOffered === true);
    if (firstOffered >= 0) rows.offers = firstOffered;
    return rows;
  };
  /** Is the folder of this `@path` still to be read? */
  const mentionUnreadIn = (active: typeof mention): boolean =>
    listPathEntries !== undefined && startToAsk(active, livePathListing()) !== undefined;
  const unifiedMentions = unifiedMentionItemsFor(mention, mentionDismissed, value, curCursor, pathListing);
  const mentionMatches = useMemo((): MentionRows => {
    const rows = unifiedMentions.map((item) => item.candidate) as string[] & { offers?: number };
    const firstOffered = unifiedMentions.findIndex((item) => item.isOffered === true);
    if (firstOffered >= 0) rows.offers = firstOffered;
    return rows;
  }, [unifiedMentions]);
  const mentionBadgeByCandidate = useMemo(() => {
    const map = new Map<string, "skill" | "agent" | "file">();
    for (const item of unifiedMentions) map.set(item.candidate, mentionBadgeLabel(item.badge));
    return map;
  }, [unifiedMentions]);
  const mentionIndex = markedMention(mention?.token, mentionMatches, mentionSel);

  // A single discriminated menu mode keeps the one `useInput` owner from double-handling keys. Precedence:
  // slash COMMAND menu (typing `/cmd`, no space) → slash ARGUMENT menu (`/cmd <value>`, after the space) →
  // `@` mention menu → none. These are naturally near-exclusive (command menu needs no space; arg needs one;
  // mention needs no leading `/`), but the explicit ordering guarantees exactly one owner.
  const mentionOpen = !slashOpen && !slashArgOpen && mentionMatches.length > 0;
  /** Since when the `@` menu stands on the screen. */
  const mentionShownAt = useRef<number | undefined>(undefined);
  useEffect(() => { mentionShownAt.current = mentionOpen ? Date.now() : undefined; }, [mentionOpen]);
  const foundNothing = !mentionOpen && !mentionDismissed && searched !== undefined && foundPaths?.asked === searched && foundPaths.complete
    ? foundPaths.nothing : undefined;
  const whyHere = mentionOpen ? whyInRows(mention, pathListing?.entries ?? [], foundPaths?.entries ?? []) : undefined;
  const startsSlash = value.startsWith("/");
  const slashHintEntry = startsSlash && !menuDismissed && !slashArgDismissed && !slashOpen && !slashArgOpen && !mentionOpen
    ? activeSlashCommandHint(value, commandEntries)
    : undefined;

  // T1 — every read below comes from the AUTHORITATIVE draft (`draftRef`) and the live copies of the
  // state this handler FOLDS, never from the render-lagged `value`/`cursor`/`historyIndex`/selection
  // state. The shadows are the whole mechanism: the handler body is unchanged, but it now computes
  // from the composer as it truly is at this keystroke rather than as React last painted it.
  //
  // The slash cards are LIVE too: which one is open and what it lists come from the draft at this
  // keystroke (`liveSlashMenus`). They used to be paint-derived ("a dropdown can only offer what the
  // user has seen"), but keys outrun frames: `/mo` + Tab inside one render window completed `/help`
  // from the stale bare-"/" list, and `/mo` + Enter submitted `/mo` because no menu was painted yet.
  // The outcome of a key sequence must not depend on how fast the screen kept up; the frame that
  // follows shows the same list. The `@`-file list arrives from a directory read, so there it can be too
  // early to know the rows (`mentionUnread`). Until the folder has been read Tab does nothing, and Enter is
  // remembered (`earlyEnter`): it sends the draft once it is known not to end in an unfinished `@path`.
  //
  // `forcePaste` marks input the terminal PROVED is pasted content (it arrived inside bracketed-paste
  // markers), so it inserts verbatim instead of being interpreted as keys or vim commands.
  const insertClipboardContent = (content: TuiClipboardContent): void => {
    const value = draftRef.current.value;
    const curCursor = Math.min(draftRef.current.cursor, value.length);
    // W5-01 — the SAME rule a terminal paste gets (see `sanitizePastedText`): a clipboard holding
    // copied terminal output carries ANSI escape sequences, and this path never passes through the
    // paste decoder, so without it ⌃V is the one paste route that can still put escape bytes into
    // the draft — and into the message that reaches the model.
    const clipText = content.kind === "text"
      ? continueBlockquotePaste(
          sanitizePastedText(content.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")),
          value,
          curCursor,
        )
      : undefined;
    // W1-13 — a big clipboard paste collapses to an atomic token, exactly like a terminal paste
    // (only when a ledger listener exists — otherwise the payload would have nowhere to live).
    const { text: pastedText, paste: collapsed }: Partial<PasteInsert> = clipText === undefined
      ? {}
      : onPasteCollapsed !== undefined ? pasteInsert(clipText, value, knownCommands.has) : { text: clipText };
    const insert = pastedText !== undefined
      ? pastedText
      : content.kind === "image" && attachmentsEnabled
        ? `@${JSON.stringify(content.path)} `
        : "";
    if (insert.length === 0) {
      // Say so: a ⌃V that silently does nothing reads as a broken key.
      setFooterNotice(content.kind === "image"
        ? "⌃V — an image is on the clipboard, but this session cannot attach files"
        : `⌃V — ${content.kind === "empty" ? clipboardEmptyMessage(content) : "nothing to paste (the clipboard is empty or unreadable here)"}`);
      return;
    }
    // W1-13 — the payload reaches App's ledger BEFORE the token lands in the draft (as for a terminal paste).
    if (collapsed !== undefined) { onPasteCollapsed?.(collapsed); }
    const next = value.slice(0, curCursor) + insert + value.slice(curCursor);
    emitChange(next);
    setCursor(curCursor + insert.length);
    if (clipText !== undefined) { onPasted?.(clipText, curCursor === 0); }
  };

  /** An Enter that came before the folder of the draft's `@path` was read, with the draft it was pressed on. */
  const earlyEnter = useRef<{ readonly value: string; readonly cursor: number; readonly input: string; readonly key: InputKey } | undefined>(undefined);
  /** True when an arrow walked the list before its folder was read and nothing was typed since. */
  const earlyWalk = useRef(false);
  /** Take the early Enter back, if its draft is still the one to send. */
  const takeEarlyEnter = (): typeof earlyEnter.current => {
    const enter = earlyEnter.current;
    earlyEnter.current = undefined;
    const { value, cursor } = draftRef.current;
    return enter !== undefined && value === enter.value && cursor === enter.cursor ? enter : undefined;
  };
  // Carry the early Enter out when the folder has been read. One that cannot be read, or takes longer than
  // MENTION_READ_LIMIT_MS, counts as empty, so the draft is sent as typed.
  useEffect(() => {
    const { value, cursor } = draftRef.current;
    const mention = mentionAt(value, cursor);
    if (mentionUnreadIn(mention)) { return; }
    const enter = takeEarlyEnter();
    if (enter === undefined || mention === undefined) { return; }
    const matches = mentionMatchesFor(mention, false, value, cursor, livePathListing());
    if (mentionEnterWaits(mention.token, matches, earlyWalk.current)) {
      setFooterNotice(`${mention.token}: Enter takes the marked file · Esc, then Enter sends it as you wrote it`);
      return;
    }
    handleChunk(enter.input, enter.key, false, true);
  }, [pathListing]);

  /** `asTyped`: this Enter sends the draft as it stands, whatever the `@` list has for it. */
  const handleChunk = (input: string, key: InputKey, forcePaste = false, asTyped = false): void => {
    if (isAside && !forcePaste && (key.upArrow || key.downArrow || key.return || key.escape)) { return; }
    if (earlyEnter.current !== undefined) {
      const behind = keyBehindEnter(input, key, forcePaste || isPrintable(input), vimEnabled && liveVim().mode === "insert");
      const enter = behind === "wait" ? undefined : takeEarlyEnter();
      if (behind === "send" && enter !== undefined) { handleChunk(enter.input, enter.key, false, true); }
    }
    if (!key.upArrow && !key.downArrow && !key.return) { earlyWalk.current = false; }
    if (footerNotice !== undefined) { setFooterNotice(undefined); }
    const value = draftRef.current.value;
    const curCursor = Math.min(draftRef.current.cursor, value.length);
    const historyIndex = draftRef.current.historyIndex;
    const slashEnter = slashEnterOverridesNewline(newlineBinding, input, key, value);
    const newlinePressed = !slashEnter && bindingMatches(newlineBinding, input, key);
    const submitPressed = slashEnter || bindingMatches(submitBinding, input, key);
    // Menu helpers historically key off Ink's `return` flag. Translate only that flag so custom
    // submit/newline chords get the same command-menu behavior without changing the reducer's key.
    const menuKey: InputKey = newlinePressed
      ? { ...key, return: false }
      : submitPressed
        ? { ...key, return: true }
        : key;
    const vim = liveVim();
    if (onMessageDraftReplaced !== undefined && messageDraft !== undefined && value === messageDraft && (forcePaste || !(vimEnabled && vim.mode === "normal"))) {
      const isTyped = !key.ctrl && !key.meta && !key.escape && !key.return && !key.tab && isPrintable(input);
      if ((forcePaste && input.length > 0) || (isTyped && !/^[\s/]/u.test(input))) {
        onMessageDraftReplaced();
        emitChange("");
        setCursor(0);
        handleChunk(input, key, forcePaste, asTyped);
        return;
      }
      if ((newlinePressed || submitPressed || key.return) && Date.now() - returnedAt.current < RETURNED_ENTER_MS) {
        setFooterNotice("Your message came back just now. Enter once more sends it.");
        return;
      }
      // A blank goes on with the message, and so does a key that changes it.
      if (isTyped ? /^\s/u.test(input) : !submitPressed && !key.return && !key.escape && !key.downArrow && !key.tab) onMessageDraftEdited?.();
    }
    // A collapsed paste is inspectable in place: Ctrl-L expands the token under the cursor, and
    // Ctrl-Shift-L collapses an unchanged payload back to its token. The ledger remains intact, so
    // submit still carries the complete paste after either form.
    const setPasteEdit = (edit: NonNullable<ReturnType<typeof expandPasteAtCursor>>): void => {
      if (edit.paste !== undefined) { onPasteCollapsed?.(edit.paste); }
      emitChange(edit.text);
      setCursor(edit.cursor);
      setFooterNotice(edit.paste === undefined ? "Enter sends all of it · Ctrl+L folds it again" : "It goes out in full · Ctrl+L opens it");
    };
    if (key.ctrl && !key.meta && input.toLowerCase() === "l" && (pasteLedger !== undefined || onDrawAgain !== undefined)) {
      const pastes = pasteLedger?.() ?? [];
      const edit = key.shift
        ? collapsePasteAtCursor(value, curCursor, pastes)
        : expandPasteAtCursor(value, curCursor, pastes) ?? collapsePasteAtCursor(value, curCursor, pastes);
      if (edit !== undefined) {
        setPasteEdit(edit);
      } else if (key.shift) {
        setFooterNotice("There is no pasted text here to fold");
      } else {
        onDrawAgain?.(); // as in a shell: another program has written over the screen
      }
      return;
    }
    const {
      menuMatches,
      slashNoMatchToken,
      slashNoMatchSuggestions,
      slashArg,
      slashArgMatches,
      slashOpen,
      slashArgOpen
    } = liveSlashMenus();
    const mention = mentionAt(value, curCursor);
    const mentionMatches = mentionMatchesFor(mention, liveMentionDismissed(), value, curCursor, livePathListing());
    const mentionUnread = !liveMentionDismissed() && mentionUnreadIn(mention);
    const mentionOpen = !asTyped && !slashOpen && !slashArgOpen && (mentionUnread || mentionMatches.length > 0);
    const slashHintEntry = !liveMenuDismissed() && !liveSlashArgDismissed() && !slashOpen && !slashArgOpen && !mentionOpen
      ? activeSlashCommandHint(value, commandEntries)
      : undefined;
    // Selections clamp against the live list — a held ↓ must step once per press.
    const menuIndex = Math.min(liveMenuSel(), Math.max(0, menuMatches.length - 1));
    const slashArgIndex = Math.min(liveSlashArgSel(), Math.max(0, slashArgMatches.length - 1));
    const mentionIndex = markedMention(mention?.token, mentionMatches, liveMentionSel());
    const slashNoMatchIndex = Math.min(liveSlashNoMatchSel(), Math.max(0, slashNoMatchSuggestions.length - 1));
    const historySearch = liveHistorySearch();
    // I7 — reverse history search owns ALL keys while active (opened with Ctrl-R below). Accepting
    // loads the match into the composer for further editing; it never auto-submits.
    if (historySearch !== undefined) {
      const action = historySearchAction(historySearch, input, key, history, { stepBinding: historySearchBinding, searchText: historySearchText });
      if (action.kind === "update") { setHistorySearch(action.state); }
      else if (action.kind === "cancel") { setHistorySearch(undefined); }
      else if (action.kind === "accept") {
        setHistorySearch(undefined);
        if (action.index !== undefined) { onPastesRestored?.(historyPastes?.(action.index) ?? []); }
        emitChange(action.value);
        setCursor(action.value.length);
      }
      return;
    }
    if (key.ctrl && !key.meta && input === "d" && value.length === 0 && !forcePaste) {
      onEndOfInput?.();
      return;
    }
    // In Vim NORMAL, Ctrl-R is redo; INSERT keeps the composer's reverse-history search binding.
    if (bindingMatches(historySearchBinding, input, key) && history.length > 0 && !(vimEnabled && vim.mode === "normal")) {
      setHistorySearch({ query: "", skip: 0 });
      return;
    }
    // I6 — Ctrl-V: system clipboard. A side effect, so it lives here rather than in the pure reducer.
    // Text inserts at the cursor (CR normalized); an image becomes an `@path ` mention that the submit
    // path attaches as a real file. The real reader is asynchronous (a hung pasteboard owner must never
    // freeze the TUI), so the content lands at wherever the cursor is when it ARRIVES.
    if (bindingMatches(clipboardBinding, input, key) && readClipboard !== undefined) {
      let content: ReturnType<TuiClipboardReader>;
      try {
        content = readClipboard();
      } catch {
        content = { kind: "empty" };
      }
      if (content instanceof Promise) {
        void content.then(insertClipboardContent, () => insertClipboardContent({ kind: "empty" }));
      } else {
        insertClipboardContent(content);
      }
      return;
    }

    // W4-06 — ⌃Y yank: re-insert the newest kill at the cursor. A side effect (reads the ring ref),
    // so it lives here beside the clipboard rather than in the pure reducer. The ring survives submit,
    // and a yanked paste-collapse token stays atomic — its exact token substring re-matches the W1-13
    // span/render helpers, so the cursor still steps over it as one unit.
    if (key.ctrl && input === "y") {
      const cut = yankLatest(killRing.current);
      if (cut !== undefined && cut.length > 0) {
        const yanked = insertAgain(cut, killedPastes.current, value);
        const next = value.slice(0, curCursor) + yanked + value.slice(curCursor);
        emitChange(next); // records the pre-yank state → ⌃⇧Z removes the yank in one atomic step
        setCursor(curCursor + yanked.length);
      }
      return;
    }
    // W4-06 — ⌃⇧Z undo (so does a plain ⌃Z that could not suspend) / ⌃_ redo (raw 0x1f, or CSI-u ctrl+_ / ctrl+shift+- / ctrl+/ under Kitty).
    // Restores an earlier (or re-applied) draft from the 200-step history; a paste token is one
    // recorded step, so it undoes/redoes whole. `suppressRecord` keeps the restore from re-recording.
    const isUndo = key.ctrl && !key.meta && (input === "z" || input === "Z");
    const isRedo = input === "\x1f" || (key.ctrl && !key.meta && (input === "_" || input === "/" || (key.shift && input === "-")));
    if (isUndo || isRedo) {
      const step = isUndo
        ? undo(editHistory.current, { value, cursor: curCursor, pastes: livePastes() })
        : redo(editHistory.current, { value, cursor: curCursor, pastes: livePastes() });
      if (step !== undefined) {
        editHistory.current = step.history;
        suppressRecord.current = true;
        onPastesRestored?.(step.snapshot.pastes ?? []);
        emitChange(step.snapshot.value);
        setCursor(step.snapshot.cursor);
      }
      return;
    }

    // W2-13 — a bare `?` on an EMPTY buffer pops the state-aware quick-help sheet. Only an empty
    // buffer qualifies, so a `?` typed mid-text is untouched — and an empty buffer means no
    // slash/mention dropdown is open, so this never steals a menu key. In vim NORMAL mode `?` is a
    // motion, so fire only from insert/non-vim to avoid fighting the vim layer.
    if (
      onQuickHelp !== undefined
      && value.length === 0
      && input === "?"
      && !key.ctrl && !key.meta && !key.return && !key.escape && !key.tab
      && !(vimEnabled && vim.mode === "normal")
    ) {
      onQuickHelp();
      return;
    }

    // When a dropdown is open it owns navigation/apply/dismiss keys; everything else falls through to
    // normal editing. One useInput owner — no competing key handlers.
    if (slashOpen) {
      if (value === "/" && (key.leftArrow || key.rightArrow) && !key.ctrl && !key.meta && !key.shift) {
        const tabs = SLASH_MENU_ALL_TABS.length;
        setMenuTab((liveMenuTab() + (key.rightArrow ? 1 : tabs - 1)) % tabs);
        setMenuSel(0);
        return;
      }
      // A digit that continues a real command name (`/m1…`) is typing, not a 1-9 quick-pick.
      const digitIsTyping = /^\d$/.test(input) && [...knownCommandTokens].some((token) => token.startsWith(`${value.toLowerCase()}${input}`));
      const action = slashMenuAction(input, menuKey, menuIndex, menuMatches.length, { digits: !digitIsTyping });
      if (action.kind === "move") { setMenuSel(action.index); setMenuNavigated(true); return; }
      if (action.kind === "dismiss") {
        // F2 — a menu the bare `/` opened is closed by taking the `/` back. Leaving it behind made
        // the next message (`fix the bug`) arrive as `/fix the bug` and die as "Unknown command".
        // So does the beginning of a name (`/mo`): the next command would be typed behind it.
        const begun = value.trim().toLowerCase();
        if (/^\/\S*$/u.test(begun) && !knownCommandTokens.has(begun)) {
          emitChange("");
          setCursor(0);
        } else {
          setMenuDismissed(true);
        }
        onEscapeConsumed?.();
        return;
      }
      if (action.kind === "apply") {
        const picked = menuMatches[action.index];
        if (picked) {
          // BLOCKER 2 (RELEASE-READINESS-200.md §3) — Enter means ONE thing: run what is typed.
          // This used to also gate on `!slashCommandOpensArgumentComposer(picked)`, so an
          // argument-taking command (e.g. `/memory`) swallowed the FIRST Enter as "accept the
          // dropdown pick" — completing the composer to `/memory ` without submitting — while a
          // no-argument command (e.g. `/help`) submitted on that same first Enter. Nothing on
          // screen distinguished the two classes before the keystroke, so users hit an
          // unresponsive Enter on the common case (typing a full command name, args or not) and
          // the footer's `⏎ run command` promise was actively false on the very frame it painted.
          // Tab is the one true "complete without submitting" gesture (below, `key.return` is
          // false so it always falls to the else branch); Enter on an EXACT typed match always
          // runs it now, bare, exactly like a no-argument command already did. A command that
          // truly requires an argument reports that itself (e.g. `/theme` bare shows the current
          // theme, `/model` bare opens the picker) rather than the composer silently blocking one
          // keystroke.
          // OMEGA-QA-041 — and Enter must never run a command the user neither typed nor selected.
          // The menu ranks fuzzily, so a fully typed token can leave a different command highlighted
          // (`/connectors` highlights `/connect`); overwriting the composer with that neighbour made
          // the footer's "Enter run" false about the very text on screen. `slash-menu-enter.ts` owns
          // the three-way decision; Tab and 1-9 stay explicit picks that complete without running.
          const outcome = resolveSlashMenuEnter({
            typed: value,
            picked,
            fromEnter: menuKey.return === true,
            navigated: liveMenuNavigated(),
            knownTokens: knownCommands,
            wantsArgument: slashCommandWantsArgument(picked)
          });
          setMenuSel(0);
          setMenuNavigated(false);
          if (outcome.kind === "run") {
            emitChange("");
            setCursor(0);
            onSubmit(outcome.text);
          } else {
            emitChange(`${outcome.name} `);
            setCursor(outcome.name.length + 1);
          }
        }
        return;
      }
      // kind === "none": fall through to text editing.
    } else if (slashArgOpen && slashArg !== undefined) {
      // Reuses slashMenuAction (incl. 1-9 quick-pick — handy for short value lists). A CHOSEN value
      // (↑/↓ then Enter, or a digit) submits the full command — the one-keystroke forms flow. An
      // un-navigated Enter runs what was typed and Tab fills without sending; see `resolveSlashArgEnter`.
      const digits = slashArgDigitsPick(slashArgChoices(slashArg.command, argSources));
      const action = slashMenuAction(input, menuKey, markedArg(slashArg, slashArgMatches, slashArgIndex), slashArgMatches.length, { digits });
      if (action.kind === "move") { setSlashArgSel(action.index); setSlashArgNavigated(true); return; }
      if (action.kind === "dismiss") {
        // Left behind, it began the next command: `/mode full-access/mode plan`.
        if (value === slashArgFilled.current) {
          emitChange("");
          setCursor(0);
        }
        slashArgFilled.current = undefined;
        setSlashArgDismissed(true);
        onEscapeConsumed?.();
        return;
      }
      if (action.kind === "apply") {
        const picked = slashArgMatches[action.index];
        if (picked !== undefined) {
          const outcome = resolveSlashArgEnter({
            command: slashArg.command,
            partial: slashArg.partial,
            picked: picked.value,
            via: menuKey.return === true ? "enter" : key.tab === true ? "tab" : "digit",
            navigated: liveSlashArgNavigated(),
            ...(picked.takesMore === true ? { pickedTakesMore: true } : {}),
            ...(picked.fillFirst === true ? { pickedFillFirst: true } : {}),
            ...(argumentChoices?.(slashArg.command) !== undefined ? { openSet: true } : {})
          });
          setSlashArgSel(0);
          setSlashArgNavigated(false);
          slashArgFilled.current = outcome.kind === "fill" && menuKey.return === true ? outcome.text : undefined;
          if (outcome.kind === "run") {
            emitChange("");
            setCursor(0);
            onSubmit(outcome.text);
          } else {
            emitChange(outcome.text);
            setCursor(outcome.text.length);
          }
        }
        return;
      }
      // kind === "none": fall through to text editing (keep typing the value re-filters the list).
    } else if (mentionOpen && mention !== undefined) {
      const action = mentionMenuAction(input, menuKey, mentionIndex, mentionUnread ? 1 : mentionMatches.length);
      if (mentionUnread && action.kind === "apply") {
        if (menuKey.return !== true) {
          setFooterNotice("The folder is still being read. Press Tab again.");
        } else {
          earlyEnter.current = { value, cursor: curCursor, input, key };
        }
        return;
      }
      if (mentionUnread && action.kind === "move" && earlyEnter.current === undefined) { earlyWalk.current = true; }
      const picked = action.kind === "apply" ? mentionMatches[action.index] : undefined;
      // "ask @john" and Enter: the search finds johnson.ts while the key goes down, and nobody can have meant a row that has
      // stood for so short a time. Tab still takes it.
      if (picked !== undefined && menuKey.return === true && liveMentionSel() === 0 && !folderRowsFor(mention, livePathListing()).includes(picked)
        && (mentionIndex < 0 || Date.now() - (mentionShownAt.current ?? Infinity) < QUESTION_NEW_MS)) {
        handleChunk(input, key, false, true);
        return;
      }
      if (action.kind === "move") { setMentionSel(action.index + 1); return; }
      if (action.kind === "dismiss") {
        // F2 — a lone `@` opened this list; Esc takes the `@` back rather than leaving it to be sent.
        if (mention.token === "@") {
          const mentionStart = curCursor - 1;
          emitChange(value.slice(0, mentionStart) + value.slice(curCursor));
          setCursor(mentionStart);
        } else {
          setMentionDismissed(true);
        }
        onEscapeConsumed?.();
        return;
      }
      // The list arrives ASYNCHRONOUSLY (a directory read). When the user finished typing the file and
      // pressed Enter as the list landed, the token already IS the highlighted file: Enter sends,
      // instead of re-inserting the same path and swallowing the send.
      if (action.kind === "apply" && !(menuKey.return === true && picked !== undefined && mentionEnterSends(mention.token, picked))) {
        if (picked !== undefined) {
          // Replace the active `@token` (mid-string safe). A directory keeps the menu open so the next
          // listing drills in; a file gets a trailing space that terminates the mention and closes the menu.
          const mentionStart = curCursor - mention.token.length;
          const insert = mentionInMessage(picked);
          emitChange(value.slice(0, mentionStart) + insert + value.slice(curCursor));
          setCursor(mentionStart + insert.length);
          setMentionSel(picked.endsWith("/") && liveMentionSel() > 0 ? 1 : 0); // who goes into a folder with the arrows is choosing
        }
        return;
      }
      // kind === "none": fall through to text editing (digits/letters keep building the path).
    }
    if (slashHintEntry !== undefined && key.escape) {
      setMenuDismissed(true);
      onEscapeConsumed?.();
      return;
    }
    if (slashNoMatchToken !== undefined) {
      // The panel shows (and its footer says "esc dismiss") even with no suggestions, where
      // `slashMenuAction` sees an empty list and answers "none" to every key. Esc still belongs to the
      // panel: close it, keep the text, and claim the key — App clears the line only for an Esc no
      // panel used, so an unclaimed Esc here wiped the typo the panel had just offered to keep.
      if (key.escape && slashNoMatchSuggestions.length === 0) {
        setMenuDismissed(true);
        onEscapeConsumed?.();
        return;
      }
      const action = slashMenuAction(input, menuKey, liveSlashNoMatchNavigated() ? slashNoMatchIndex : -1, slashNoMatchSuggestions.length);
      if (action.kind === "move") {
        setSlashNoMatchSel(action.index);
        setSlashNoMatchNavigated(true);
        return;
      }
      if (action.kind === "dismiss") {
        setMenuDismissed(true);
        onEscapeConsumed?.();
        return;
      }
      if (action.kind === "apply") {
        // GATE-TUI-001..004 — Enter here used to REPLACE the typed token with the highlighted
        // suggestion, in argument mode. `slash-menu-enter.ts` owns the decision for both panels:
        // Enter runs what was typed, Tab / 1-9 / Enter-after-navigating applies the suggestion.
        const picked = slashNoMatchSuggestions[action.index];
        const outcome = resolveSlashNoMatchEnter({
          typed: value,
          ...(picked !== undefined ? { suggestion: picked } : { suggestion: undefined }),
          fromEnter: menuKey.return === true,
          navigated: liveSlashNoMatchNavigated()
        });
        setMenuSel(0);
        setSlashNoMatchSel(0);
        setSlashNoMatchNavigated(false);
        if (outcome.kind === "run") {
          if (outcome.text.length === 0) {
            return;
          }
          emitChange("");
          setCursor(0);
          onSubmit(outcome.text);
          return;
        }
        emitChange(`${outcome.name} `);
        setCursor(outcome.name.length + 1);
        return;
      }
    }

    // F2 — App put this line back because the registry did not know its first token. While it is
    // untouched, Enter takes the offer the footer makes: send it to the model as a message.
    // SC-002 — starting a new `/command` instead of pressing Enter replaces the restored draft cleanly
    // so subsequent slash commands (`/status`, `/exit`, etc.) are never concatenated onto the failed line.
    if (
      messageDraft !== undefined
      && value === messageDraft
      && !forcePaste
    ) {
      if (!newlinePressed && (submitPressed || (key.return && !key.shift && !key.meta))) {
        emitChange("");
        setCursor(0);
        onSubmit(value, { asMessage: true });
        takeBack();
        return;
      }
      if (input.startsWith("/") && !key.ctrl && !key.meta && !key.escape) {
        onMessageDraftReplaced?.();
        emitChange(input);
        setCursor(input.length);
        setMenuDismissed(false);
        setMenuSel(0);
        setMenuNavigated(false);
        return;
      }
    }

    // K2 — vim layer (after menus: an OPEN menu keeps owning Esc/nav; insert mode passes through).
    // T2 — a PASTE never folds through the vim layer: pasting `dd` into NORMAL mode must insert two
    // characters, not delete two lines.
    if (vimEnabled && !forcePaste) {
      // Terminals/PTYs coalesce fast keystrokes into ONE chunk ("dd" arrives as a single input), so
      // NORMAL mode folds each char through the vim layer — operators still compose, and chars after
      // an insert-entering key (`ihello`) type as text.
      if (vim.mode === "normal" && input.length > 1 && !key.ctrl && !key.meta && !key.return && !key.escape) {
        const noFlags = { return: false, escape: false, ctrl: false, meta: false };
        let v = vim;
        let val = value;
        let cur = curCursor;
        let submitted: string | undefined;
        const chars = [...input];
        for (let idx = 0; idx < chars.length; idx += 1) {
          if (v.mode === "insert") {
            const rest = chars.slice(idx).join("");
            if (rest.length > 0 && suppressRecord.current) { suppressRecord.current = false; }
            val = val.slice(0, cur) + rest + val.slice(cur);
            cur += rest.length;
            break;
          }
          const a = applyVim(v, val, cur, chars[idx]!, noFlags);
          if (a.kind === "state") { v = a.vim; }
          else if (a.kind === "history") {
            const step = a.direction === "undo"
              ? undo(editHistory.current, { value: val, cursor: cur, pastes: livePastes() })
              : redo(editHistory.current, { value: val, cursor: cur, pastes: livePastes() });
            if (step !== undefined) {
              editHistory.current = step.history;
              suppressRecord.current = true;
              v = a.vim;
              onPastesRestored?.(step.snapshot.pastes ?? []);
              val = step.snapshot.value;
              cur = step.snapshot.cursor;
            }
          }
          else if (a.kind === "edit") {
            if (suppressRecord.current && a.edit.value !== val) { suppressRecord.current = false; }
            v = a.vim;
            val = a.edit.value;
            cur = a.edit.cursor;
            if (a.edit.submit !== undefined) { submitted = a.edit.submit; }
          }
        }
        setVim(v);
        if (val !== value) { emitChange(val); }
        setCursor(cur);
        if (submitted !== undefined && submitted.length > 0) { onSubmit(submitted); }
        return;
      }
      const action = applyVim(vim, value, curCursor, input, key);
      // Esc that leaves INSERT (or cancels a pending `d`) is the vim layer's; App must not also treat
      // it as "stop the turn". A second Esc, already in NORMAL, is App's again.
      if (key.escape && (vim.mode === "insert" || vim.pendingOp !== undefined)) { onEscapeConsumed?.(); }
      if (action.kind === "state") { setVim(action.vim); return; }
      if (action.kind === "history") {
        const step = action.direction === "undo"
          ? undo(editHistory.current, { value, cursor: curCursor, pastes: livePastes() })
          : redo(editHistory.current, { value, cursor: curCursor, pastes: livePastes() });
        if (step !== undefined) {
          editHistory.current = step.history;
          suppressRecord.current = true;
          setVim(action.vim);
          onPastesRestored?.(step.snapshot.pastes ?? []);
          emitChange(step.snapshot.value);
          setCursor(step.snapshot.cursor);
        }
        return;
      }
      if (action.kind === "swallow") { return; }
      if (action.kind === "edit") {
        setVim(action.vim);
        if (action.edit.value !== value) { emitChange(action.edit.value); }
        setCursor(action.edit.cursor);
        if (action.edit.submit !== undefined && action.edit.submit.length > 0) {
          onSubmit(action.edit.submit);
          if (action.edit.value === value) { emitChange(""); }
        }
        return;
      }
      // "passthrough" (insert mode) → the standard composer path below.
    }

    if (key.downArrow && !key.ctrl && !key.meta && !key.shift && !key.super && historyIndex <= 0 && cursorOneRowDown(value, curCursor, rowWidthRef.current) === undefined) {
      // On a folded paste Down goes into it. Enter does not: right behind a paste it sends the message.
      const opened = pasteLedger === undefined ? undefined : expandPasteAtCursor(value, curCursor, pasteLedger());
      if (opened !== undefined) { setPasteEdit(opened); return; }
      if (onBelow !== undefined) { onBelow(); return; }
    }
    // W5-01 — the parked draft rides in the ref for the same reason the draft itself does: two keys
    // inside one commit window (↑ then ↓ from a fast hand) must see what the first one parked, not
    // what React last painted.
    const parkedDraft = draftRef.current.draft; const waited = key.upArrow && !key.ctrl && !key.meta && !key.shift && value === "" && historyIndex === 0 ? takeWaiting?.() : undefined; if (waited !== undefined) { emitChange(waited); setCursor(waited.length); return; }
    const result = applyComposerKey(
      {
        value,
        historyIndex,
        cursor: curCursor,
        ...(parkedDraft !== undefined ? { draft: parkedDraft } : {})
      },
      input,
      key,
      up.lines,
      commands,
      {
        collapsePastes: onPasteCollapsed !== undefined,
        isCommand: knownCommands.has,
        forcePaste,
        newlineBinding,
        submitBinding,
        rowWidth: rowWidthRef.current
      }
    );
    const pasted = key.ctrl || key.meta ? undefined : forcePaste ? input : pasteChunkText(input);
    if (pasted !== undefined) { onPasted?.(pasted, curCursor === 0); }
    else if (!key.ctrl && !key.meta && input.length >= TYPED_AT_ONCE) { onPasted?.(input, false); }
    // W1-13 — a collapsed paste's payload goes to App's ledger BEFORE any state lands, so the
    // token in the draft is never without its payload.
    if (result.collapsedPaste !== undefined) {
      onPasteCollapsed?.(result.collapsedPaste);
    }
    // W4-06 — a ⌃K/⌃U/⌃W cut lands on the kill ring so ⌃Y can yank it back (the ring survives submit).
    if (result.killed !== undefined) {
      killRing.current = kill(killRing.current, result.killed);
      if (result.killed.length > 0) { killedPastes.current = pastesIn(result.killed, livePastes()); }
    }
    // Only a move through history brings back the pastes of an earlier line; typing the same words does not.
    if (result.historyIndex !== historyIndex) {
      if (historyIndex === 0) { parkedPastes.current = livePastes(); }
      if (result.historyIndex > 0) {
        onPastesRestored?.(historyPastes?.(up.places[up.lines.length - result.historyIndex] ?? -1) ?? []);
      } else if (key.downArrow) {
        onPastesRestored?.(parkedPastes.current);
      }
    }
    if (result.historyIndex !== historyIndex) {
      setHistoryIndex(result.historyIndex);
    }
    if (result.cursor !== curCursor) {
      setCursor(result.cursor);
    }
    if (result.value !== value) {
      emitChange(result.value);
      if (key.upArrow || key.downArrow) {
        // FIX.2 — history recall changed the value. If the recalled line is a `/command`, the slash menu would
        // otherwise re-open and STEAL the next ↑/↓ (menu nav), trapping the user. Keep dropdowns CLOSED during
        // history cycling so ↑/↓ keep walking history; a real edit (below) re-opens them.
        if (!liveMenuDismissed()) { setMenuDismissed(true); }
        if (!liveSlashArgDismissed()) { setSlashArgDismissed(true); }
        if (!liveMentionDismissed()) { setMentionDismissed(true); }
      } else {
        // Editing the line re-opens a menu the user had dismissed with Esc (or closed during history recall).
        if (liveMenuDismissed()) { setMenuDismissed(false); }
        if (liveSlashArgDismissed()) { setSlashArgDismissed(false); }
        if (liveMentionDismissed()) { setMentionDismissed(false); }
      }
      setMenuSel(0);
      setMenuTab(0);
      setMenuNavigated(false);
      setSlashNoMatchSel(0);
      setSlashArgSel(0); setSlashArgNavigated(false); // a new value query starts un-navigated, like the menu
      setMentionSel(0);
    }
    if (result.submit !== undefined) {
      onSubmit(result.submit);
      // Submit also clears the line (the reducer returns value:"" but onChange only fires on a diff,
      // so clear explicitly when the submitted text was already empty).
      if (result.value === value) {
        emitChange("");
      }
      takeBack();
    }
    // W5-01 — record the parking LAST: `emitChange` above clears it (any non-history edit ends the
    // parking), so writing it earlier would be undone by the very history move that set it.
    draftRef.current = { ...draftRef.current, draft: result.draft };
  };

  // ── T2/T3 · TERMINAL INPUT DECODING ─────────────────────────────────────────────────────────────
  //
  // Ink hands us one call per stdin data event, so a bracketed paste arrives as THREE unrelated
  // calls (`[200~`, the payload, `[201~`) and a coalesced `"text\r"` arrives with `key.return`
  // unset. The decoder spans those events and resolves both before any key logic runs; see
  // `terminal-input.ts` for the full rationale and the reference model (crossterm's `Event::Paste`).
  const decoder = useRef(createPasteDecoder());
  const pasteBurst = useRef(createPasteBurstStateMachine({ activeIdleMs: PASTE_BURST_CHAR_INTERVAL_MS, enterSuppressMs: PASTE_BURST_CHAR_INTERVAL_MS })); // Only an Enter in the same breath as pasted lines is one of them. Pressed once they stand in the box, by a person or by a program that drives the chat, it sends them.
  const pasteBurstTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A chunk that carried a Tab inside typed text (`/mo⇥` from a fast typist) is replayed piece by piece,
  // each Tab as the completion key it was — see `slashTabPieces`.
  const handleTyped = (text: string, key: InputKey): void => {
    const pieces = key.tab ? undefined : slashTabPieces(text, draftRef.current.value);
    if (pieces === undefined) {
      handleChunk(text, key);
      return;
    }
    for (const piece of pieces) {
      handleChunk(piece === "\t" ? "" : piece, piece === "\t" ? TAB_KEY : PLAIN_KEY);
    }
  };
  // Ctrl+Enter keeps its Ctrl only when a binding asks for it (`submit=ctrl+enter`); otherwise it is
  // plain Enter as before, never a Ctrl chord with no letter (which reads as ⌃U and clears the line).
  const enterKey = (ctrl: boolean): InputKey => {
    const ctrlReturn: InputKey = { ...RETURN_KEY, ctrl: true };
    return ctrl && (bindingMatches(submitBinding, "", ctrlReturn) || bindingMatches(newlineBinding, "", ctrlReturn))
      ? ctrlReturn
      : RETURN_KEY;
  };
  const applyEvents = (events: readonly TerminalInputEvent[], input: string, key: InputKey): void => {
    for (const event of events) {
      if (event.kind === "raw" && isComposerCtrlEnterSequence(input)) {
        // xterm modifyOtherKeys Ctrl+Enter (`[27;5;13~`) reaches us as raw text with no flags.
        handleChunk("", enterKey(true));
      } else if (event.kind === "raw") {
        handleTyped(input, key);
      } else if (event.kind === "paste") {
        handleChunk(event.text, PLAIN_KEY, true);
        if (event.unmarked === true && !pasteRecoveryActive()) onLinesKept?.();
      } else if (event.kind === "text") {
        handleTyped(event.text, PLAIN_KEY);
      } else if (event.kind === "newline") {
        handleChunk("", NEWLINE_KEY);
      } else if (key.shift || key.meta) {
        // Kitty CSI-u Shift+Enter is printable `\r` with shift set; the decoder emits `submit`.
        handleChunk("", NEWLINE_KEY);
      } else {
        handleChunk("", enterKey(key.ctrl));
      }
    }
  };
  useEffect(() => () => {
    if (flushTimer.current !== undefined) { clearTimeout(flushTimer.current); }
    if (pasteBurstTimer.current !== undefined) { clearTimeout(pasteBurstTimer.current); }
  }, []);
  // After the flush timer closed a paste with no end marker, later chunks of that paste arrive as
  // plain runs, and a trailing `line\r` chunk decodes to text + SUBMIT — half a paste was sent to the
  // model. While recovering, a line break that rides in the SAME chunk as text is content, not Enter;
  // a lone ⏎ keypress still sends, and the late end marker (or a quiet window) ends the recovery.
  const pasteRecoveryUntil = useRef(0);
  const pasteRecoveryActive = (): boolean => pasteRecoveryUntil.current > Date.now();
  const keepPasteTailInDraft = (events: readonly TerminalInputEvent[], input: string): readonly TerminalInputEvent[] => {
    if (/\x1b?\[201~/.test(input)) {
      pasteRecoveryUntil.current = 0; // the paste's own end marker: it is over
    } else {
      pasteRecoveryUntil.current = Date.now() + PASTE_RECOVERY_MS;
    }
    const carriesText = events.some((event) => event.kind === "text" || event.kind === "paste");
    return carriesText ? events.map((event) => (event.kind === "submit" ? { kind: "newline" } : event)) : events;
  };
  // Live PTY: advertised ⌥⏎ arrives as ESC then CR on two events. App's idle Esc-clear must also
  // defer (see App.tsx) or the first event wipes the draft and the second submits it. The vim state
  // and cursor are remembered with it: in vim INSERT the ESC half has already switched to NORMAL, where
  // Return SUBMITS — so without undoing that, ⌥⏎ sent the draft instead of breaking the line.
  const pendingAltEnter = useRef<{ readonly at: number; readonly vim: VimState; readonly cursor: number } | undefined>(undefined);

  const onKey = (input: string, key: InputKey & Pick<Key, "eventType">): void => {
    if (key.eventType === "release") {
      return;
    }
    if (isForRows?.(key as Key) === true) {
      return;
    }
    // POSIX terminals deliver Ctrl-Z to raw-mode programs as input. Let the App hand it to the
    // shell; standalone Composer mounts without this callback and retain their editing behavior.
    if (key.ctrl && !key.meta && !key.shift && input === "z" && onSuspend?.() === true) {
      return;
    }
    // A held Enter can also arrive as one chunk of several returns, which would otherwise read as a paste.
    if ((key.return || /^\r+$/u.test(input)) && !key.shift && !key.meta && !decoder.current.isPasting() && holdsEnter?.(draftRef.current.value) === true) {
      return;
    }
    if (flushTimer.current !== undefined) {
      clearTimeout(flushTimer.current);
      flushTimer.current = undefined;
    }
    adoptWhatWasWritten();
    // Never on an Esc: App may already have armed the clear for THIS keypress, and a menu that is about
    // to use the key has not said so yet. A repeated Esc re-arms the clear in App anyway.
    if (!key.escape && settleDueEscape?.() === true) {
      adoptExternalDraft("");
    }
    const pending = pendingAltEnter.current;
    if (key.escape && !key.return && !isUnambiguousEscape(key)) {
      pendingAltEnter.current = { at: Date.now(), vim: liveVim(), cursor: draftRef.current.cursor };
    } else if (
      key.return
      && !key.shift
      && pending !== undefined
      && Date.now() - pending.at < COMPOSER_ALT_ENTER_MS
    ) {
      pendingAltEnter.current = undefined;
      if (vimEnabled && pending.vim.mode === "insert" && liveVim().mode !== "insert") {
        setVim(VIM_INSERT);
        setCursor(Math.min(pending.cursor, draftRef.current.value.length));
      }
      applyEvents([{ kind: "newline" }], "", NEWLINE_KEY);
      return;
    } else {
      pendingAltEnter.current = undefined;
    }
    // ⌃J is a line feed (`\n`) where Enter is a carriage return: the one newline chord every terminal
    // delivers distinctly, with no keyboard-protocol setup (Claude Code and Codex bind it the same way).
    if (input === "\n" && !key.return && !decoder.current.isPasting()) {
      applyEvents([{ kind: "newline" }], "", NEWLINE_KEY);
      return;
    }
    const isWriting = draftRef.current.value.length > 0 && !decoder.current.isPasting();
    let events = decoder.current.push(input);
    if (pasteRecoveryActive()) {
      events = keepPasteTailInDraft(events, input);
    } else if (isWriting && /[^\r]\n$/u.test(input)) {
      // On a slow connection ⌃J arrives in one read with the letters before it. It is still ⌃J. Only a whole line into
      // an empty draft is sent: a program that drives the chat writes it like that.
      events = events.map((event) => (event.kind === "submit" ? { kind: "newline" } : event));
    } else if (!decoder.current.isPasting() && !carriesPasteMarker(input)) {
      const hasUnmarkedPaste = events.some((event) => event.kind === "paste" && event.unmarked === true);
      if (hasUnmarkedPaste) {
        // Seed the burst state machine so a trailing CR from an unbracketed SSH/Windows paste becomes a newline.
        pasteBurst.current.onChar(input);
        if (pasteBurstTimer.current !== undefined) clearTimeout(pasteBurstTimer.current);
        pasteBurstTimer.current = setTimeout(() => {
          pasteBurstTimer.current = undefined;
          pasteBurst.current.reset();
        }, PASTE_BURST_CHAR_INTERVAL_MS);
      } else if (pasteBurst.current.shouldSuppressEnter() && (key.return || input === "\r")) {
        const decision = pasteBurst.current.onEnter();
        if (decision.some((item) => item.kind === "newline" || item.kind === "hold")) {
          events = [{ kind: "newline" }];
        }
      }
    }
    applyEvents(events, input, key);
    // A terminal that opens a paste and never closes it must not swallow the user's typing forever:
    // arm a short timer that flushes whatever was buffered as a paste.
    if (decoder.current.isPasting()) {
      flushTimer.current = setTimeout(() => {
        flushTimer.current = undefined;
        applyEvents(decoder.current.flush(), "", PLAIN_KEY);
        // The flush may have cut a SLOW paste short (a laggy SSH/mosh link can pause longer than the
        // flush window mid-paste). Until its real end marker shows up, the rest of it is still paste.
        pasteRecoveryUntil.current = Date.now() + PASTE_RECOVERY_MS;
      }, PASTE_FLUSH_MS);
    }
  };
  const { internal_handOnNow: handOnNow, internal_eventEmitter } = useStdin() as ReturnType<typeof useStdin> & { readonly internal_handOnNow?: (may: ((read: string) => boolean) | undefined) => void };
  // A box in which a question is answered goes the usual way.
  useEffect(() => {
    if (answeringQuestion === true || handOnNow === undefined) return undefined;
    const leaves = boxHasKeys();
    handOnNow(mayHandOnNow);
    return () => {
      handOnNow(undefined);
      leaves();
    };
  }, [answeringQuestion, handOnNow]);
  // Ink gives the Delete key the same name as Backspace. What the terminal has sent is seen here, right before Ink's own reading of it.
  const forwardDelete = useRef(false);
  useEffect(() => {
    const seeKey = (event: string): void => { forwardDelete.current = regExpTest(DELETE_KEY, event); };
    internal_eventEmitter?.prependListener("input", seeKey);
    return () => { internal_eventEmitter?.off("input", seeKey); };
  }, [internal_eventEmitter]);
  const inputHandlerRef = useRef<(input: string, typedKey: Key) => void>(() => {});
  inputHandlerRef.current = (input, typedKey) => {
    if (mouseSelRef.current !== undefined) setMouseSel(undefined);
    const key = forwardDelete.current ? { ...typedKey, forwardDelete: true } : typedKey;
    // Typing and Backspace or Ctrl-U read as one chunk (`fixx`, Backspace, Enter on a slow link) are the keys
    // they were typed as.
    const typed = decoder.current.isPasting() || pasteRecoveryActive() ? undefined : typedKeys(input);
    if (typed === undefined) {
      onKey(input, key);
      return;
    }
    for (const step of typed) { onKey(step.input, step.key); }
  };
  const stableInputHandler = useCallback((input: string, typedKey: Key) => {
    inputHandlerRef.current(input, typedKey);
  }, []);
  useInput(stableInputHandler);

  useEffect(() => {
    if (sendWaitingEnter === undefined) { return; }
    sendWaitingEnter.current = (input, key) => {
      if (key.eventType === "release" || decoder.current.isPasting()) { return; }
      adoptWhatWasWritten();
      const enter = earlyEnter.current !== undefined && keyBehindEnter(input, key, false) === "send" ? takeEarlyEnter() : undefined;
      if (enter !== undefined) { handleChunk(enter.input, enter.key, false, true); }
    };
    return () => { sendWaitingEnter.current = undefined; };
  });

  // One cursor: where the terminal shows its own, its cell stays empty here.
  const drawsCursor = !hardwareCursor;
  const cursorGlyph = cursorOn && drawsCursor ? CURSOR_GLYPH : " ";
  const inBox = (tone: Tone): string => toneColour(theme, tone, undefined);
  const blockColor = inBox("accent");
  const empty = value.length === 0;
  // A message that came back stands there like marked text, because the first letter takes its place.
  const isMarkedWhole = isReturned || (isMessageBack && !empty && value === messageDraft && !(vimEnabled && vim.mode === "normal"));
  // W1-13 — paste tokens tint accent so `[pasted 300 lines — sent in full]` reads as ONE atomic
  // object, not typed text. (A token split across soft-wrapped visual lines loses the tint on the
  // partial halves — the pattern no longer matches — which is cosmetic only.)
  // Mid-line cursors invert the existing grapheme cell in place (zero added columns, so words
  // never split and blink-off never leaves a phantom space). When Ink's styling is disabled
  // (chalk level 0) or the cell has zero display width (e.g. U+200B), fall back to prefixing
  // `CURSOR_GLYPH` on blink-on only so the cursor stays visible without a phantom space on blink-off.
  const renderLineRun = (run: ComposerLineRun, i: number) => {
    const { raised } = rolesOf(theme);
    if (run.isToken) {
      return <Text key={i} bold inverse={run.isCursor && cursorOn && drawsCursor} color={toneColour(theme, "bright", "raised")} {...(raised === undefined ? {} : { backgroundColor: raised })}>{pieceWords(run.text, raised !== undefined)}</Text>;
    }
    const { plate } = rolesOf(theme);
    if ((isMarkedWhole || run.isSelected === true) && (!run.isCursor || !cursorOn || !drawsCursor)) {
      return <Text key={i} bold={isMarkedWhole} inverse={plate === undefined} color={toneColour(theme, "plateInk", "plate")} {...(plate === undefined ? {} : { backgroundColor: plate })}>{run.text}</Text>;
    }
    const textColor = inBox("bright");
    if (!run.isCursor || !cursorOn || !drawsCursor) {
      return <Text key={i} color={textColor}>{run.text}</Text>;
    }
    if (INK_INVERSE_SUPPORTED && stringWidth(run.text) > 0) {
      return <Text key={i} color={blockColor} inverse>{run.text}</Text>;
    }
    return (
      <Fragment key={i}>
        <Text color={blockColor}>{CURSOR_GLYPH}</Text>
        <Text color={textColor}>{run.text}</Text>
      </Fragment>
    );
  };
  // S10 — visual lines (post-wrap, with the cursor mapped onto its line). Text width = the words of a surface − one cell for the cursor behind the
  // Clamp to live TTY width so Ink's synchronous resize repaint never paints a stale wide box into a narrower terminal.
  const { stdout } = useStdout();
  const effectiveColumns = columns !== undefined && stdout?.isTTY && (stdout.columns ?? 0) > 0
    ? Math.min(columns, stdout.columns)
    : columns;
  // last letter; `0` when no `columns` → no soft-wrap (one visual line per logical line, as before).
  const page = effectiveColumns === undefined ? undefined : Math.max(1, Math.floor(effectiveColumns));
  const textWidth = page !== undefined ? Math.max(8, roomToWrite(page) - 1) : 0;
  rowWidthRef.current = textWidth > 0 ? textWidth : Infinity;
  const hidden = useMemo(() => keysHidden(value, curCursor), [value, curCursor]);
  const visualLines = useMemo(() => composerVisualLines(draftOnScreen(hidden?.text ?? value), hidden?.cursor ?? curCursor, textWidth), [value, hidden, curCursor, textWidth]);
  // Behind the key where there is room for it, else in the row below the box.
  const keyNoteFits = hidden?.isLast === true && textWidth > displayWidth(`${visualLines.at(-1)?.text ?? ""}   ${LOOKS_LIKE_A_KEY}`);
  useLayoutEffect(() => {
    const offsetAtCell = (row: number, col: number, clampBounds: boolean): number | undefined => {
      const element = wordsRef.current;
      const origin = absoluteLayoutOrigin(element);
      if (origin === undefined || historySearch !== undefined) return undefined;
      const height = element?.yogaNode?.getComputedHeight() ?? 0;
      const rawLine = row - 1 - origin.y;
      if (!clampBounds && (rawLine < 0 || rawLine >= height)) return undefined;
      if (draftRef.current.value !== value) return -1;
      if (rawLine < 0) return 0;
      if (rawLine >= height) return value.length;
      const shown = Math.min(Math.max(shownRows.start, shownRows.start + rawLine - (shownRows.start > 0 ? 1 : 0)), shownRows.end - 1);
      const place = composerOffsetAt(draftOnScreen(hidden?.text ?? value), hidden?.cursor ?? curCursor, textWidth, shown, Math.max(0, col - 1 - origin.x));
      return hidden === undefined ? place : behindHidden(value, place);
    };
    if (clickRef !== undefined) {
      clickRef.current = (row, col) => {
        const at = offsetAtCell(row, col, false);
        if (at === undefined) return false;
        if (at < 0) return true;
        setMouseSel(undefined);
        setCursor(vimEnabled && liveVim().mode === "normal" ? Math.max(0, Math.min(at, value.length - 1)) : at);
        return true;
      };
    }
    if (mouseRef !== undefined) {
      mouseRef.current = (event) => {
        if (event.kind === "press") {
          mousePressRef.current = undefined;
          if (event.button !== "left") return false;
          const at = offsetAtCell(event.row, event.col, false);
          if (at === undefined) {
            if (mouseSelRef.current !== undefined) setMouseSel(undefined);
            return false;
          }
          if (at < 0) return true;
          const nowMs = Date.now();
          const prev = lastBoxClickRef.current;
          const again =
            prev !== undefined &&
            nowMs - prev.at < 450 &&
            prev.row === event.row &&
            Math.abs(prev.col - event.col) <= 1;
          const clicks = again ? (prev.clicks % 3) + 1 : 1;
          lastBoxClickRef.current = { at: nowMs, col: event.col, row: event.row, clicks };
          const unit =
            clicks === 2
              ? composerWordRange(value, at)
              : clicks === 3
                ? composerLineRange(value, at)
                : { from: at, to: at };
          mousePressRef.current = { anchorFrom: unit.from, anchorTo: unit.to, clicks, col: event.col, row: event.row };
          setCursor(vimEnabled && liveVim().mode === "normal" ? Math.max(0, Math.min(at, value.length - 1)) : at);
          setMouseSel(unit.to > unit.from ? unit : undefined);
          return true;
        }
        const press = mousePressRef.current;
        if (press === undefined) return false;
        if (event.kind === "drag") {
          const at = offsetAtCell(event.row, event.col, true);
          if (at === undefined || at < 0) return true;
          const unit =
            press.clicks === 2
              ? composerWordRange(value, at)
              : press.clicks === 3
                ? composerLineRange(value, at)
                : { from: at, to: at };
          const from = Math.min(press.anchorFrom, unit.from);
          const to = Math.max(press.anchorTo, unit.to);
          setMouseSel(to > from ? { from, to } : undefined);
          return true;
        }
        // release
        mousePressRef.current = undefined;
        const sel = mouseSelRef.current;
        if (sel !== undefined && sel.to > sel.from && value.length > 0) {
          const picked = value.slice(sel.from, sel.to);
          if (picked.length > 0) onCopySelection?.(picked);
        }
        return true;
      };
    }
    if (copySelectedRef !== undefined) {
      copySelectedRef.current = () => {
        const sel = mouseSelRef.current;
        if (sel === undefined || sel.to <= sel.from) return false;
        const picked = draftRef.current.value.slice(sel.from, sel.to);
        if (picked.length === 0) return false;
        onCopySelection?.(picked);
        setMouseSel(undefined);
        return true;
      };
    }
    return () => {
      if (clickRef !== undefined) clickRef.current = undefined;
      if (mouseRef !== undefined) mouseRef.current = undefined;
      if (copySelectedRef !== undefined) copySelectedRef.current = undefined;
    };
  });
  // The hardware cursor sits on the row that holds the caret, behind the text before it.
  const cursorRow = visualLines.findIndex((vline) => vline.cursorCol !== undefined);
  const cursorRowLine = cursorRow >= 0 ? visualLines[cursorRow] : undefined;
  const menuHeight = Math.min(MENU_ROWS, mentionOpen ? mentionMatches.length : slashOpen ? menuMatches.length : slashArgOpen ? slashArgMatches.length : 0);
  const shownRows = draftWindow(visualLines.length, cursorRow, stdout?.isTTY === true ? stdout.rows - menuHeight : undefined);
  const cursorColumn = historySearch !== undefined
    ? displayWidth(withHiddenKeys(historySearch.query))
    : cursorRowLine === undefined
    ? 0
    : displayWidth(cursorRowLine.text.slice(0, cursorRowLine.cursorCol ?? 0));
  const pickedCommand = slashOpen ? menuMatches[menuIndex] : undefined;
  const argDigits = slashArg !== undefined && slashArgDigitsPick(slashArgChoices(slashArg.command, argSources));
  // A line is marked only where Enter takes it: a list of values that nobody has moved in runs what is typed.
  const menuMark = pickedCommand === undefined || slashMenuEnterTakes({
    typed: value,
    picked: pickedCommand,
    navigated: liveMenuNavigated(),
    knownTokens: knownCommands,
    wantsArgument: slashCommandWantsArgument(pickedCommand)
  }) ? menuIndex : -1;

  // Between the list and the box: below the box it would push the box up when a menu opens.
  const argMark = slashArg === undefined ? -1 : markedArg(slashArg, slashArgMatches, slashArgIndex);
  const isMarked = slashOpen ? menuMark >= 0 : slashArgOpen ? argMark >= 0 : mentionOpen ? mentionIndex >= 0 : liveSlashNoMatchNavigated();
  const listShown = slashOpen || slashArgOpen || mentionOpen
    || ((messageDraft === undefined || value !== messageDraft) && (slashHintEntry !== undefined || slashNoMatchToken !== undefined));
  useEffect(() => { onMenuActiveChange?.(listShown); }, [listShown, onMenuActiveChange]);
  const menuHint = !listShown ? undefined : isMarked ? CHOICE_HINT : SEND_HINT;
  const hasTabs = slashOpen && value === "/";
  const listHint = menuHint === undefined || !hasTabs ? menuHint : `${GROUPS_HINT} · ${menuHint.replace(" · Esc", ` · ${SEARCH_HINT} · Esc`)}`;

  const pasteHere = placeholderSpanBefore(value, curCursor) ?? placeholderSpanAfter(value, curCursor);
  const hasPaste = pasteLedger !== undefined && pastePlaceholderSpans(value).length > 0;
  const pasteNote = !hasPaste ? undefined : pasteHere === undefined ? "The pasted text goes out in full"
    : historyIndex <= 0 && cursorOneRowDown(value, curCursor, rowWidthRef.current) === undefined ? "It goes out in full · Down opens it" : "It goes out in full · Ctrl+L opens it";
  const hint = said !== undefined
    ? said
    : historySearch !== undefined
    ? undefined // the list above says the keys
    : footerNotice !== undefined
      ? footerNotice
    : hidden?.hasKey === true && !keyNoteFits
      ? LOOKS_LIKE_A_KEY
    : menuHint !== undefined
      ? undefined
    : foundNothing !== undefined
      ? nameOnScreen(foundNothing.find((one) => page === undefined || cellWidth(one) <= insideMargins(page) - 6) ?? foundNothing.at(-1)!)
    : messageDraft !== undefined && value === messageDraft
        ? messageDraftNote ?? `${value.trim().split(/\s+/)[0] ?? value} is not a command · Enter sends it as a message`
        : answeringQuestion
          ? slashQuestionHint()
        : inputCostPreview !== undefined
        ? formatInputCostPreview(inputCostPreview)
        : empty ? note?.empty : [note?.written, pasteNote].filter(Boolean).join(" · ");

  return (
    <Box flexDirection="column" marginTop={1}>
      {hardwareCursor && !isAside && cursorRowLine !== undefined ? <HardwareCursor anchor={wordsRef} column={cursorColumn} row={historySearch !== undefined ? 0 : cursorRow - shownRows.start + (shownRows.start > 0 ? 1 : 0)} shownRef={cursorInInputRef} /> : null}
      {historySearch !== undefined ? (
        <HistoryMenu theme={theme} history={history} search={historySearch} searchText={historySearchText} {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})} />
      ) : slashOpen ? (
        <SlashMenu
          theme={theme}
          entries={menuMatches}
          {...(hasTabs ? { title: SLASH_MENU_ALL_TABS.map(({ label }, at) => ({ label, isChosen: at === menuTab })) } : {})}
          selected={menuMark}
          hint={listHint}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : slashArgOpen ? (
        <SlashMenu
          theme={theme}
          entries={slashArgMatches.map((c) => ({
            name: c.value,
            summary: c.summary,
            ...(slashArg !== undefined && c.value === argumentNow?.(slashArg.command) ? { right: "now" } : {}),
            matchPositions: c.matchPositions,
            ...(argDigits ? {} : { digitsOff: true })
          }))}
          selected={argMark}
          surface="value"
          {...(slashArg === undefined ? {} : { title: slashArg.command })}
          hint={listHint}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : mentionOpen ? (
        <SlashMenu
          theme={theme}
          entries={mentionMatches.map((c) => {
            const badge = mentionBadgeByCandidate.get(c);
            return {
              name: nameOnScreen(c),
              summary: whyHere?.get(c) ?? "",
              ...(badge !== undefined ? { right: badge } : {}),
            };
          })}
          {...(foundPaths?.isCut === true && foundPaths.asked === searched ? { title: `Files · more than ${foundPaths.entries.length.toLocaleString("en-US")} fit` } : {})}
          typed={mention === undefined ? "" : regExpReplace(mention.token, /^@"?/u, "")}
          selected={mentionIndex}
          surface="file"
          hint={listHint}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : slashHintEntry !== undefined ? (
        <SlashCommandHint
          theme={theme}
          entry={slashHintEntry}
          hint={listHint}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : slashNoMatchToken !== undefined ? (
        <SlashNoMatchesHint
          theme={theme}
          token={slashNoMatchToken}
          suggestions={slashNoMatchSuggestions}
          selected={liveSlashNoMatchNavigated() ? slashNoMatchIndex : -1}
          hint={listHint}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : null}
      <WriteBox
        theme={theme}
        columns={page}
        isLow={isLowWindow(rows)}
        {...(kept === undefined ? {} : { kept })}
        note={hint}
        lastCells={shownRows.end < visualLines.length ? textWidth : displayWidth(empty ? placeholder : (visualLines.at(-1)?.text ?? "")) + 1 + (keyNoteFits ? displayWidth(LOOKS_LIKE_A_KEY) + 3 : 0)}
        {...(said !== undefined && isSaidStrongly ? { noteTone: "waits" as const } : {})}
        {...(vimEnabled ? { right: vimModeHint(vim) } : {})}
        {...(mode !== undefined ? { mode } : {})}
      >
        <Box ref={wordsRef} flexDirection="column">
        {historySearch !== undefined ? (
          <Text wrap="truncate-start">
            <Text color={inBox("bright")}>{withHiddenKeys(historySearch.query)}</Text>
            {drawsCursor ? <Text color={blockColor}>{cursorGlyph}</Text> : " "}
            {historySearch.query === "" ? <Text color={inBox("dim")}>{TYPE_TO_SEARCH}</Text> : null}
          </Text>
        ) : null}
        {historySearch === undefined && shownRows.start > 0 ? <Text color={inBox("dim")}>{hiddenRowsText(shownRows.start, "above")}</Text> : null}
        {historySearch !== undefined ? null : (() => {
          let runningOffset = 0;
          const lineOffsets: number[] = [];
          if (mouseSel !== undefined && hidden === undefined) {
            for (let idx = 0; idx < visualLines.length; idx += 1) {
              const vl = visualLines[idx]!;
              lineOffsets.push(runningOffset);
              runningOffset += vl.text.length;
              // Logical newlines advance by 1 between non-wrapped logical lines.
              if (idx + 1 < visualLines.length && value[runningOffset] === "\n") runningOffset += 1;
            }
          }
          return visualLines.slice(shownRows.start, shownRows.end).map((vline, at) => {
            const index = shownRows.start + at;
            const isFirst = index === 0;
            if (empty && isFirst) {
              const words = page === undefined ? placeholder : placeholderIn(placeholder, textWidth);
              const isDrawn = drawsCursor && !isAside;
              const letter = isDrawn ? words.slice(0, graphemeSpanAt(words, 0).end) : "";
              const color = inBox(isAsked ? "waits" : "dim");
              return (
                <Box key={index}>
                  <Text wrap="truncate-end">
                    {isDrawn ? <ComposerCaret color={blockColor} letter={letter} letterColor={color} blinking={blinking} lastEditAtRef={lastEditAtRef} wakeRef={wakeCaretRef} /> : null}
                    <Text color={color} bold={isAsked}>{words.slice(letter.length)}</Text>
                  </Text>
                </Box>
              );
            }
            const plan = composerLineRuns(vline.text, vline.cursorCol);
            const lineStart = lineOffsets[index];
            const runs =
              mouseSel !== undefined && lineStart !== undefined
                ? applySelectionToLineRuns(plan.runs, mouseSel.from - lineStart, mouseSel.to - lineStart)
                : plan.runs;
            return (
              <Box key={index}>
                <Text>
                  {runs.map(renderLineRun)}
                  {plan.trailingCursor ? <Text color={blockColor}>{cursorGlyph}</Text> : null}
                  {keyNoteFits && index === visualLines.length - 1 ? <Text color={inBox("muted")}>{`${plan.trailingCursor ? "" : " "}· ${LOOKS_LIKE_A_KEY}`}</Text> : null}
                </Text>
              </Box>
            );
          });
        })()}
        {historySearch === undefined && shownRows.end < visualLines.length ? <Text color={inBox("dim")}>{hiddenRowsText(visualLines.length - shownRows.end, "below")}</Text> : null}
        </Box>
      </WriteBox>
    </Box>
  );
});

/** From when on an Enter in a message that came back is meant for it (ms). */
const RETURNED_ENTER_MS = 1_200;

/** The place in `value` whose place on the screen, where keys are hidden, is `shown`: the first one that is not before it. */
function behindHidden(value: string, shown: number): number {
  let from = 0;
  let to = value.length;
  while (from < to) {
    const middle = (from + to) >> 1;
    if ((keysHidden(value, middle)?.cursor ?? middle) < shown) from = middle + 1;
    else to = middle;
  }
  return from;
}
