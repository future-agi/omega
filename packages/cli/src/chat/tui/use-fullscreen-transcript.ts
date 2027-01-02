import { stripVTControlCharacters } from "node:util";
import { type DOMElement, drawNode, useStdout } from "ink";
import { type RefObject, useInsertionEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { firstWholeRow, type SeenRow, seenRow } from "./above-card.js";
import { forTerminal } from "./answer-files.js";
import { ChatFind } from "./chat-find.js";
import { ChatRows, type PaintedBar } from "./chat-rows.js";
import {
  ChatSelection,
  type SelectModeKey,
  type SelectModeKind,
  type SelectModeSnapshot,
} from "./chat-selection.js";
import { drawWholeStarOnly } from "./components/StartStar.js";
import { type DrawnRows, drawnRows, linkAt, partAt, partsIn, withoutMargin, wordsIn } from "./drawn-text.js";
import { CHAT_START, ChatScroll, type DrawnItem, RUNNING_ANSWER } from "./fullscreen-scroll.js";
import { createKeyPainter } from "./key-painter.js";
import { YOGA_EDGE_TOP } from "./live-region-cap.js";
import { type MotionLevel, subscribeMotion } from "./motion.js";
import type { MouseButtonEvent } from "./mouse.js";
import { barColumn, marginOf } from "./page.js";
import { RightSide, type RightSideInput } from "./right-side.js";
import {
  AIR_BELOW_OWN_FROM,
  APART_FROM_ROWS,
  drawNews,
  drawOwnMessage,
  hasBarColumn,
  LANDING_MS,
  LANDING_STEPS,
  lighter,
  OWN_MESSAGE_FROM_ROWS,
  thumbOf,
  type WaysDown,
  withBar,
} from "./scroll-rows.js";
import { firstWordsRow, StepsPlace, stepsIn } from "./steps-place.js";
import type { TuiTheme } from "./theme.js";
import type { TuiMessage } from "./types.js";
import { WheelRows } from "./wheel-step.js";

/**
 * Renders that a new height may ask for in one synchronous commit chain. A settled layout needs one or two; React
 * aborts the whole app at 50 nested updates.
 */
const MAX_MEASURE_RENDERS_PER_CHAIN = 8;
/** Far enough up to reach the first message of any transcript (the scroll clamps it). */
const TOP_ROWS = Number.MAX_SAFE_INTEGER / 4;

type BoxRef = RefObject<DOMElement | null>;

/**
 * Content-addressed scroll anchor (adopted from Codex `transcript_view.rs`):
 * addresses a reading position by `(messageId, logicalLineOffset)` instead of a raw row index so
 * terminal resize reflows, inline part disclosure height changes, and older-history prepends never
 * jump the user's reading position.
 */
export interface TranscriptAnchor {
  readonly messageId: string;
  /** 0-based logical line offset within `messageId` (counting hard lines, not wrapped terminal rows). */
  readonly logicalLineOffset: number;
  /** Proportional visual offset within `messageId` (0..1) used as fallback when drawn rows aren't measured yet. */
  readonly ratio: number;
  /** Normalized leading snippet of the anchored logical line for exact reflow re-locking. */
  readonly lineHint?: string;
}

/** Logical line map computed from drawn rows (collapsing soft-wrapped rows into logical lines). */
interface LogicalLineEntry {
  readonly logicalLine: number;
  readonly startRow: number;
  readonly endRow: number;
  readonly text: string;
}

function logicalLinesOf(rows: DrawnRows): readonly LogicalLineEntry[] {
  const entries: LogicalLineEntry[] = [];
  let logical = 0;
  let startRow = 0;
  let text = "";
  for (let r = 0; r < rows.length; r += 1) {
    const pieces = wordsIn(rows[r]);
    const rowText = pieces.map((p) => p.text).join(" ").trim();
    const goesOn = pieces.at(-1)?.goesOn === true;
    if (text.length === 0) {
      startRow = r;
      text = rowText;
    } else if (rowText.length > 0) {
      text = `${text} ${rowText}`;
    }
    if (!goesOn || r === rows.length - 1) {
      entries.push({ logicalLine: logical, startRow, endRow: r, text: text.trim() });
      logical += 1;
      text = "";
    }
  }
  return entries;
}

/**
 * Capture a content-addressed {@link TranscriptAnchor} from a visual `(messageId, visualRow)` pair
 * and its laid-out {@link DrawnRows} (or raw message text as fallback).
 */
export function captureTranscriptAnchor(
  messageId: string,
  visualRow: number,
  rows?: DrawnRows,
  rawText?: string,
): TranscriptAnchor {
  const clampedRow = Math.max(0, visualRow);
  if (rows !== undefined && rows.length > 0) {
    const entries = logicalLinesOf(rows);
    const matched = entries.find((e) => clampedRow >= e.startRow && clampedRow <= e.endRow) ?? entries.at(-1);
    const logicalLineOffset = matched?.logicalLine ?? 0;
    const hint = matched?.text.slice(0, 64);
    return {
      messageId,
      logicalLineOffset,
      ratio: Math.min(1, clampedRow / Math.max(1, rows.length)),
      ...(hint !== undefined && hint.length > 0 ? { lineHint: hint } : {}),
    };
  }
  const rawLines = (rawText ?? "").split("\n");
  const logicalLineOffset = Math.min(clampedRow, Math.max(0, rawLines.length - 1));
  const hint = rawLines[logicalLineOffset]?.trim().slice(0, 64);
  return {
    messageId,
    logicalLineOffset,
    ratio: Math.min(1, logicalLineOffset / Math.max(1, rawLines.length)),
    ...(hint !== undefined && hint.length > 0 ? { lineHint: hint } : {}),
  };
}

/**
 * Resolve a {@link TranscriptAnchor} back to a visual row index inside `rows` after a terminal resize
 * reflow or inline disclosure height change. Matches by `lineHint` first when unique, then by exact
 * `logicalLineOffset`, and falls back to proportional `ratio`.
 */
export function resolveTranscriptAnchorRow(
  anchor: TranscriptAnchor,
  rows: DrawnRows | undefined,
  totalVisualRows?: number,
): number {
  if (rows !== undefined && rows.length > 0) {
    const entries = logicalLinesOf(rows);
    if (anchor.lineHint !== undefined && anchor.lineHint.length >= 6) {
      const needle = anchor.lineHint.toLowerCase();
      const byHint = entries.find((e) => e.text.toLowerCase().includes(needle));
      if (byHint !== undefined) return byHint.startRow;
    }
    const byLogical = entries[Math.min(anchor.logicalLineOffset, Math.max(0, entries.length - 1))];
    if (byLogical !== undefined) return byLogical.startRow;
    return Math.min(rows.length - 1, Math.max(0, Math.round(anchor.ratio * rows.length)));
  }
  if (totalVisualRows !== undefined && totalVisualRows > 0) {
    return Math.min(totalVisualRows - 1, Math.max(0, Math.round(anchor.ratio * totalVisualRows)));
  }
  return Math.max(0, anchor.logicalLineOffset);
}

/**
 * Detect whether `next` was formed by prepending older history messages before `prev`.
 * Returns the number of newly prepended messages (`> 0`), or `0` if this is not a history prepend.
 */
export function detectPrependedHistoryCount(
  prev: readonly TuiMessage[],
  next: readonly TuiMessage[],
): number {
  const prevFirst = prev.find((m) => m.id !== CHAT_START.id)?.id;
  if (prevFirst === undefined || next.length <= prev.length) return 0;
  const nextIdx = next.findIndex((m) => m.id === prevFirst);
  const prevIdx = prev.findIndex((m) => m.id === prevFirst);
  if (nextIdx <= prevIdx) return 0;
  return nextIdx - prevIdx;
}

/**
 * Reconcile an active {@link TranscriptAnchor} after history prepends or message updates.
 * Preserves the exact `(messageId, logicalLineOffset)` when the anchored message still exists;
 * if removed, falls back to the nearest surviving older message.
 */
export function reconcileTranscriptAnchor(
  anchor: TranscriptAnchor | undefined,
  prev: readonly TuiMessage[],
  next: readonly TuiMessage[],
): TranscriptAnchor | undefined {
  if (anchor === undefined) return undefined;
  if (anchor.messageId === RUNNING_ANSWER) return anchor;
  if (next.some((m) => m.id === anchor.messageId)) return anchor;
  const prevIdx = prev.findIndex((m) => m.id === anchor.messageId);
  if (prevIdx < 0) return undefined;
  const nextIds = new Set(next.map((m) => m.id));
  for (let i = prevIdx - 1; i >= 0; i -= 1) {
    const candidate = prev[i]!;
    if (nextIds.has(candidate.id)) {
      return { messageId: candidate.id, logicalLineOffset: 0, ratio: 0 };
    }
  }
  return undefined;
}

/** Public Select Mode controller exposed on {@link FullscreenTranscript}. */
export interface TranscriptSelectModeController {
  readonly isActive: () => boolean;
  readonly mode: () => SelectModeKind;
  readonly state: () => SelectModeSnapshot;
  readonly enter: (kind?: "cursor" | "visual" | "visual-line") => boolean;
  readonly exit: () => void;
  readonly yank: () => string | undefined;
  readonly handleKey: (ch: string, key?: SelectModeKey) => boolean;
}

export interface FullscreenTranscriptInput {
  readonly enabled: boolean;
  readonly messages: readonly TuiMessage[];
  readonly columns: number;
  /** Anything else that changes a message's rendered height for the same width (e.g. `/verbose`). */
  readonly layoutKey: string;
  /** Rows of the window assumed until it has been laid out once. */
  readonly fallbackViewportRows: number;
  /** The rows of the whole window. */
  readonly windowHeight: number;
  /** The box of what stands below the chat while Omega works. */
  readonly liveRef: BoxRef;
  /** The message box with the empty row above it: there the line about a new message stands. Nothing is in it while a question has that place. */
  readonly boxRef: BoxRef;
  readonly theme: TuiTheme;
  /** `/access on`: a reader says every row that changes. So the own message is not kept at the top, and no scroll bar is drawn. */
  readonly isRead: boolean;
  /** `/motion`: a message one goes to is lighter for a moment only with all of it. */
  readonly motion: MotionLevel;
  /** What the keys and the mouse do when the picture is painted. */
  readonly waysDown: RefObject<WaysDown>;
  /** Puts marked text on the clipboard; returns the word that says so, and a shorter one for a narrow window. */
  readonly copy: (text: string) => readonly string[];
  /** The word that stands on the screen now. */
  readonly copySaid: (word: string) => void;
  /** Whether mouse selection release automatically copies to clipboard (default true). */
  readonly copyOnSelect?: boolean;
  /** Optional pressed-link callback (tactile WorkFlowCard active press highlight). */
  readonly onPressLink?: (address: string | undefined) => void;
  /** Opens what stands behind an address that was clicked. False for an address that opens nothing. */
  readonly open?: (address: string) => boolean;
  /** Whether a click opens something at this moment. */
  readonly opensNow?: () => boolean;
  /** What is listed beside the chat where the window has room for it. */
  readonly rightSide?: RightSideInput;
  /** Optional initial expanded part ids for per-cell inline disclosure. */
  readonly initialExpandedPartIds?: ReadonlySet<string>;
}

export interface FullscreenTranscript {
  /** The messages to draw, oldest first. */
  readonly visible: readonly TuiMessage[];
  /** Rows to leave between them and the running answer. */
  readonly gap: number;
  /** The window: what stands above or below it is cut off. */
  readonly viewportRef: BoxRef;
  /** The column inside the window: one child box per `visible` message, the gap if there is one, the running answer. */
  readonly contentRef: BoxRef;
  /** Whether the newest row is on the screen. */
  readonly atEnd: () => boolean;
  /** Current content-addressed scroll anchor (`undefined` when following bottom). */
  readonly anchor: () => TranscriptAnchor | undefined;
  /** Scroll directly to a content-addressed `(messageId, logicalLineOffset)` anchor. */
  readonly scrollToAnchor: (anchor: TranscriptAnchor) => boolean;
  /** Per-message/part ids currently expanded inline (tool groups, reasoning blocks, etc.). */
  readonly expandedPartIds: ReadonlySet<string>;
  /** Toggle inline expansion for a single message/part id and smoothly re-anchor on height change. */
  readonly togglePartExpanded: (id: string) => void;
  /** Set inline expansion explicitly for a single message/part id. */
  readonly setPartExpanded: (id: string, expanded: boolean) => void;
  /** Check whether a message/part id is currently expanded inline. */
  readonly isPartExpanded: (id: string) => boolean;
  /** Scroll by `rows` (positive = toward older messages). */
  readonly scrollBy: (rows: number) => void;
  /** The same for the wheel (wheel-step.ts): what comes within one picture is one movement. `isUsual`: the person has not set how far a report goes, so a hard flick may go further. */
  readonly wheelBy: (rows: number, isUsual?: boolean) => void;
  /** Scroll one window (less a small overlap) toward older (`up`) or newer (`down`) messages. */
  readonly page: (direction: "up" | "down") => void;
  /** Goes to the person's own message above, or to the next one below. */
  readonly toOwnMessage: (direction: "up" | "down") => void;
  /** A button of the mouse on the own message at the top or on the line about a new message. True when it was for one of them. */
  readonly clicked: (event: MouseButtonEvent) => boolean;
  /** What a click in this cell of the screen would open because it stands on a row that opens; both counted from 1. */
  readonly openerAt: (row: number, col: number) => string | undefined;
  /** Everything in the drawn messages that a click opens, from the top; `isSeen`: it stands in the window. */
  readonly openers: () => readonly { readonly address: string; readonly isSeen: boolean }[];
  /** Brings such a row into the window. */
  readonly showOpener: (address: string) => void;
  /** Something in the chat opens or closes now. The rows above it stay where they are, so the row that was clicked stays under the pointer. */
  readonly keepPlace: () => void;
  /** Jump back to the newest row (a new turn does this). From then on the window follows what is written. */
  readonly toLatest: () => void;
  /** Jump to the first line of the transcript. */
  readonly toOldest: () => void;
  /** The same by the name that a button or a key looks for. */
  readonly scrollToBottom: () => void;
  /** Whether Omega has said something below the window since the person scrolled up. False at the end, and once its beginning was seen. */
  readonly hasNewBelow: () => boolean;
  /** So many answers came below since then; one that is only being written counts as one. */
  readonly unreadBelowCount: () => number;
  /** Remember where the chat stands now; what it returns puts it back there. */
  readonly remember: () => () => void;
  /** The rows of a message as it is laid out, without an id of the running answer; undefined when it is not. */
  readonly drawn: (id?: string) => string | undefined;
  /** Finding words in it. */
  readonly find: ChatFind;
  /** Vim-like keyboard Select Mode controller. */
  readonly selectMode: TranscriptSelectModeController;
  /** Marking with the mouse. */
  readonly selection: {
    readonly mouse: (event: MouseButtonEvent) => "opened" | "click" | "marking" | "beside";
    readonly say: (words: readonly string[], forMs?: number) => void;
    readonly copySeen: () => boolean;
    readonly clear: () => void;
    readonly letGo: () => void;
    readonly wheel: () => void;
  };
}

function inkRootOf(node: DOMElement): DOMElement {
  let current = node;
  while (current.parentNode !== undefined) current = current.parentNode;
  return current;
}

/** The row of a box on the screen, counted from 0. */
function screenRow(node: DOMElement): number {
  let row = 0;
  for (let current: DOMElement | undefined = node; current !== undefined; current = current.parentNode)
    row += current.yogaNode?.getComputedTop() ?? 0;
  return row;
}

/** The first text in a box, in the order of its rows: a name in the margin lies beside them. */
function firstText(node: DOMElement): string | undefined {
  for (const child of node.childNodes) {
    if (child.nodeName === "#text" || child.style.position === "absolute") continue;
    if (child.nodeName === "ink-text")
      return child.childNodes.map((text) => (text.nodeName === "#text" ? text.nodeValue : "")).join("");
    const text = firstText(child);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** A surface begins with an edge (components/surface/AirRow.tsx): a row of half signs, or of blanks on its colour. */
const beginsWithEdge = (box: DOMElement): boolean => /^(?:▄+| {2,})$/u.test(firstText(box) ?? "");

const EMPTY: readonly TuiMessage[] = [];

/** Stable layout digest for the expanded inline parts set so Yoga & ChatScroll re-measure cleanly. */
function expandedLayoutDigest(ids: ReadonlySet<string>): string {
  if (ids.size === 0) return "";
  return `:exp=${[...ids].sort().join(",")}`;
}

/**
 * The scrolling chat of the full screen. `ChatScroll` holds the place; here it meets the layout: Ink calls
 * `onComputeLayout` of its root for every commit before it paints, so every frame is put to its place with the heights
 * it really has, also when only the running answer grew and the App did not render.
 */
export function useFullscreenTranscript(input: FullscreenTranscriptInput): FullscreenTranscript {
  const {
    enabled,
    messages,
    columns,
    layoutKey,
    fallbackViewportRows,
    windowHeight,
    boxRef,
    liveRef,
    theme,
    isRead,
    motion,
    waysDown,
    copy,
    copySaid,
    copyOnSelect,
    onPressLink,
    initialExpandedPartIds,
  } = input;
  const viewportRef = useRef<DOMElement | null>(null);
  const contentRef = useRef<DOMElement | null>(null);
  const scrollRef = useRef<ChatScroll | undefined>(undefined);
  const selectionRef = useRef<ChatSelection | undefined>(undefined);
  const anchorRef = useRef<TranscriptAnchor | undefined>(undefined);
  const pendingReanchorRef = useRef<TranscriptAnchor | undefined>(undefined);
  const materializeAnchorRef = useRef<() => TranscriptAnchor | undefined>(() => anchorRef.current);
  const prevMessagesRef = useRef<readonly TuiMessage[]>(messages);
  const [expandedPartIds, setExpandedPartIds] = useState<ReadonlySet<string>>(
    () => new Set(initialExpandedPartIds ?? []),
  );
  const expandedRef = useRef<ReadonlySet<string>>(expandedPartIds);
  expandedRef.current = expandedPartIds;

  const effectiveLayoutKey = `${layoutKey}${expandedLayoutDigest(expandedPartIds)}`;

  const scroll = (scrollRef.current ??= new ChatScroll(Math.max(3, fallbackViewportRows), (id) => {
    selectionRef.current?.renamed(RUNNING_ANSWER, id);
    findRef.current?.renamed(RUNNING_ANSWER, id);
    if (anchorRef.current?.messageId === RUNNING_ANSWER) {
      anchorRef.current = { ...anchorRef.current, messageId: id };
    }
    if (pendingReanchorRef.current?.messageId === RUNNING_ANSWER) {
      pendingReanchorRef.current = { ...pendingReanchorRef.current, messageId: id };
    }
  }));
  const findRef = useRef<ChatFind | undefined>(undefined);
  const [, draw] = useReducer((frame: number) => frame + 1, 0);
  const drawAsked = useRef(false);
  const hooked = useRef<{ readonly remove: () => void; readonly repaint: () => void } | undefined>(undefined);
  const chain = useRef(0);
  const wasLaidOutAnew = useRef(false);

  // Detect history prepends BEFORE calling scroll.setMessages so we can preserve the exact
  // content-addressed reading anchor when older history pages arrive at the top.
  if (enabled) {
    const prevMessages = prevMessagesRef.current;
    if (prevMessages !== messages) {
      const prepended = detectPrependedHistoryCount(prevMessages, messages);
      anchorRef.current = reconcileTranscriptAnchor(materializeAnchorRef.current(), prevMessages, messages);
      if (prepended > 0 && anchorRef.current !== undefined) {
        pendingReanchorRef.current = anchorRef.current;
      }
      prevMessagesRef.current = messages;
    }
    scroll.setMessages(messages, columns, effectiveLayoutKey);
  }
  /** The messages of the last picture with nothing new below it. */
  const nothingNewIn = useRef(messages);
  const noteNews = (): void => {
    if (!scroll.saysNews) nothingNewIn.current = searched.current;
  };
  const unreadBelowCount = (): number => {
    if (!enabled || !scroll.saysNews) return 0;
    const known = new Set(nothingNewIn.current.map(({ id }) => id));
    let count = 0;
    for (let at = searched.current.length - 1; at >= 0 && !known.has(searched.current[at]!.id); at -= 1) {
      const { role, text, failedTurn, trouble } = searched.current[at]!;
      if ((role === "assistant" && text.trim() !== "") || failedTurn !== undefined || trouble !== undefined)
        count += 1;
    }
    return Math.max(1, count);
  };
  const { start, end, gap } = enabled ? scroll.window() : { start: 0, end: 0, gap: 0 };
  const visible = enabled ? messages.slice(start, end) : EMPTY;
  const isUp = enabled && scroll.isUp;
  const { atEnd } = scroll;
  const saysNews = enabled && scroll.saysNews;
  const shown = useRef({ start, end, gap, visible, isUp, atEnd, saysNews });
  // A drawing can be given up for a smaller one that comes first. So this is written when the boxes are really there: such an effect runs
  // before Ink lays them out. Else the old boxes would be taken for the messages of a window that nobody saw.
  useInsertionEffect(() => {
    shown.current = { start, end, gap, visible, isUp, atEnd, saysNews };
  });

  /** Whether the boxes that are there hold all that is seen now, and nobody who draws the App has to know more than it knew. */
  const isAllDrawn = (): boolean => {
    const { current: was } = shown;
    const now = scroll.window();
    return (
      now.start >= was.start &&
      now.end <= was.end &&
      now.gap === was.gap &&
      scroll.isUp === was.isUp &&
      scroll.atEnd === was.atEnd &&
      scroll.saysNews === was.saysNews
    );
  };
  /**
   * Most steps of a wheel stay within the messages that are drawn already. The column is then only put to another row, and the App, which
   * would come to the same boxes again, is not drawn: a key that comes meanwhile would wait for it. False when it has to be drawn.
   */
  const moveOnly = (): boolean => {
    const root = viewportRef.current === null ? undefined : inkRootOf(viewportRef.current);
    if (root?.onComputeLayout === undefined || root.onRender === undefined || !isAllDrawn()) return false;
    root.onComputeLayout();
    // The layout can find that the end is reached, or that a message is lower than was thought.
    if (!isAllDrawn()) return false;
    root.onRender();
    return true;
  };
  // Many notches in one read are one frame.
  const drawSoon = (): void => {
    if (drawAsked.current) return;
    drawAsked.current = true;
    queueMicrotask(() => {
      drawAsked.current = false;
      if (hooked.current !== undefined && !moveOnly()) draw();
    });
  };

  const outside = useRef({
    copy,
    copySaid,
    copyOnSelect,
    onPressLink,
    columns,
    theme,
    isRead,
    motion,
    open: input.open,
    opensNow: input.opensNow,
  });
  outside.current = {
    copy,
    copySaid,
    copyOnSelect,
    onPressLink,
    columns,
    theme,
    isRead,
    motion,
    open: input.open,
    opensNow: input.opensNow,
  };
  const boxOf = (id: string): DOMElement | undefined => {
    const boxes = (contentRef.current?.childNodes ?? []).filter((node): node is DOMElement => node.nodeName === "ink-box");
    return id === RUNNING_ANSWER ? boxes.at(-1) : boxes[shown.current.visible.findIndex((message) => message.id === id)];
  };
  /** The rows of the terminal in which the chat stands. */
  const windowRows = (): { readonly top: number; readonly rows: number } =>
    viewportRef.current === null
      ? { top: 0, rows: 0 }
      : { top: screenRow(viewportRef.current), rows: viewportRef.current.yogaNode?.getComputedHeight() ?? 0 };
  /** The own message that stands in the first of them now. */
  const ownMessage = (): TuiMessage | undefined =>
    !outside.current.isRead && windowRows().rows >= OWN_MESSAGE_FROM_ROWS ? scroll.ownMessageAbove() : undefined;
  /** The rows of the whole picture, as it was painted last. */
  const pictureRows = useRef(0);
  /** An empty row stands below the own message, unless the next one begins right there. */
  const hasAirBelowOwn = (message: TuiMessage): boolean => {
    if (pictureRows.current < AIR_BELOW_OWN_FROM || windowRows().rows < APART_FROM_ROWS) return false;
    const next = scroll.pointAt(1)?.id;
    return next === message.id || searched.current[scroll.order(next ?? "")]?.role !== "user";
  };
  /** The first rows of the window that are not the text itself. */
  const coveredRows = (): number => {
    const message = ownMessage();
    return message === undefined ? 0 : hasAirBelowOwn(message) ? 2 : 1;
  };
  /** The upper edge goes through the chat. */
  const isCutAbove = useRef(false);
  /** The row for the line about a new message: the empty one right above the message box, so nothing moves when it comes. */
  const newsRow = (): number | undefined =>
    enabled && scroll.saysNews && boxRef.current !== null ? screenRow(boxRef.current) : undefined;
  /** The rows of the last picture and what stands in them: nearly all of them stand there again. */
  const looked = useRef<Map<string, SeenRow>>(new Map());

  /** Latest cheap `(id, row)` top-of-viewport point; full `drawnRows` anchor capture happens lazily off the 16ms scroll hot path. */
  const anchorPointRef = useRef<{ readonly id: string; readonly row: number } | undefined>(undefined);
  const anchorDirtyRef = useRef(false);

  const materializeAnchor = (): TranscriptAnchor | undefined => {
    if (!anchorDirtyRef.current) return anchorRef.current;
    anchorDirtyRef.current = false;
    const point = anchorPointRef.current;
    if (point === undefined) {
      anchorRef.current = undefined;
      return undefined;
    }
    const box = boxOf(point.id);
    const drawn = box === undefined ? undefined : drawnRows(box);
    const raw = searched.current.find((m) => m.id === point.id)?.text;
    anchorRef.current = captureTranscriptAnchor(point.id, point.row, drawn, raw);
    return anchorRef.current;
  };
  materializeAnchorRef.current = materializeAnchor;

  /** Record top-of-viewport anchor point in O(1) without walking Yoga/drawnRows on every scroll frame. */
  const refreshAnchor = (): void => {
    if (scroll.atEnd) {
      anchorPointRef.current = undefined;
      anchorRef.current = undefined;
      anchorDirtyRef.current = false;
      return;
    }
    const point = scroll.pointAt(coveredRows());
    if (point === undefined) return;
    if (anchorPointRef.current?.id === point.id && anchorPointRef.current.row === point.row) return;
    anchorPointRef.current = point;
    anchorDirtyRef.current = true;
  };

  /** Jump directly to a content-addressed `(messageId, logicalLineOffset)` anchor. */
  const scrollToAnchor = (target: TranscriptAnchor): boolean => {
    const exists =
      target.messageId === RUNNING_ANSWER || searched.current.some((m) => m.id === target.messageId);
    if (!exists) return false;
    wheel.settle();
    const box = boxOf(target.messageId);
    const drawn = box === undefined ? undefined : drawnRows(box);
    const row = resolveTranscriptAnchorRow(target, drawn);
    anchorPointRef.current = { id: target.messageId, row };
    anchorDirtyRef.current = false;
    anchorRef.current = target;
    pendingReanchorRef.current = target;
    scroll.show(target.messageId, row, coveredRows());
    drawSoon();
    return true;
  };

  /** Toggle or set per-cell inline disclosure while keeping the reading position anchored smoothly. */
  const setPartExpanded = (id: string, expanded: boolean): void => {
    const current = expandedRef.current;
    if (current.has(id) === expanded) return;
    // Preserve current reading anchor (or anchor on the toggled cell if currently scrolled up).
    if (!scroll.atEnd) {
      refreshAnchor();
      const currentAnchor = materializeAnchor();
      if (currentAnchor !== undefined) {
        pendingReanchorRef.current = currentAnchor;
      }
    }
    const next = new Set(current);
    if (expanded) next.add(id);
    else next.delete(id);
    expandedRef.current = next;
    setExpandedPartIds(next);
  };

  const togglePartExpanded = (id: string): void => {
    setPartExpanded(id, !expandedRef.current.has(id));
  };

  /**
   * The first rows of the chat below the own message: nothing of a surface without a word of it, and above a card only whole things. Further
   * up (`isFurtherUp`) only the text moves: nothing is left out.
   */
  const dressTop = (lines: string[], painted: readonly string[], from: number, isFurtherUp: boolean): void => {
    const covered = coveredRows();
    // An own message whose words are all to be seen has lost only its upper edge: it stays, or nothing would say what the text belongs to.
    const isOwn = covered === 0 && searched.current[scroll.order(scroll.pointAt(0)?.id ?? "")]?.role === "user";
    const isWhole = waysDown.current.hasCard === true && scroll.atEnd && !isOwn;
    const seen: SeenRow[] = [];
    const before = looked.current;
    looked.current = new Map();
    for (const row of painted) {
      const one = before.get(row) ?? seenRow(row);
      looked.current.set(row, one);
      seen.push(one);
      // Without a card nothing further down matters.
      if (!isWhole && seen.length > covered && seen.at(-1)!.hasWords) break;
    }
    lines.fill("", from + covered, from + (isFurtherUp ? covered : firstWholeRow(seen, covered, isWhole)));
  };
  /** Both are painted into the finished picture. The own message changes only with the message, the width, the colours and the mouse. */
  const paintedBar = useRef<PaintedBar | undefined>(undefined);
  const ownRow = useRef<{ readonly of: readonly unknown[]; readonly row: string } | undefined>(undefined);
  const withRows = (picture: string): string => {
    const message = ownMessage();
    const newsAt = newsRow();
    const { isUp: isFurtherUp } = shown.current;
    paintedBar.current = undefined;
    if (message === undefined && newsAt === undefined && !isFurtherUp && landing.current === undefined && !isCutAbove.current) return picture;
    const { columns: width, theme: colours, isRead: isHeard } = outside.current;
    const ways = waysDown.current;
    const lines = picture.split("\n");
    pictureRows.current = lines.length;
    const { top: from, rows: high } = windowRows();
    const painted = lines.slice(from, from + high);
    if (message !== undefined && from >= 0 && from < lines.length) {
      const of = [message, width, colours, ways.hasMouse, ways.hasKeys];
      if (ownRow.current === undefined || ownRow.current.of.some((part, at) => part !== of[at]))
        ownRow.current = {
          of,
          row: drawOwnMessage({
            text: message.text,
            columns: width,
            theme: colours,
            hasMouse: ways.hasMouse,
            hasKeys: ways.hasKeys,
          }),
        };
      lines[from] = ownRow.current.row;
      if (hasAirBelowOwn(message) && from + 1 < from + high && from + 1 < lines.length) lines[from + 1] = "";
    }
    // A button that is held at the newest line keeps the chat there: that is not further up.
    if (isCutAbove.current && !isHeard) dressTop(lines, painted, from, isFurtherUp && !scroll.isHeldByHand);
    const here = landing.current === undefined ? undefined : scroll.ownMessageHere();
    if (here !== undefined) {
      const { top } = windowRows();
      for (let row = top; row < Math.min(top + here.rows, lines.length); row += 1)
        lines[row] = lighter(lines[row]!, colours, landing.current!.left / LANDING_STEPS);
    }
    if (newsAt !== undefined && newsAt >= 0 && newsAt < lines.length && stripVTControlCharacters(lines[newsAt] ?? "").trim() === "")
      lines[newsAt] = drawNews(width, colours);
    const place = !isFurtherUp || isHeard || !hasBarColumn(width) ? undefined : scroll.placeInAll();
    const thumb = place === undefined ? undefined : thumbOf(place, high);
    if (thumb !== undefined) {
      const column = barColumn(width);
      paintedBar.current = { column, top: from, rows: high, ...thumb };
      for (let row = 0; row < high; row += 1)
        lines[from + row] = withBar(lines[from + row]!, column + 1, colours, row >= thumb.from && row < thumb.to);
    }
    return lines.join("\n");
  };
  /** The person has just gone to a message of theirs: it is lighter for so many steps more. */
  const landing = useRef<{ left: number; readonly end: () => void } | undefined>(undefined);
  const endLanding = (): void => {
    landing.current?.end();
    landing.current = undefined;
  };
  const goToOwnMessage = (direction: "up" | "down"): void => {
    wheelRef.current?.settle();
    scroll.toOwnMessage(direction);
    endLanding();
    if (outside.current.motion === "full")
      landing.current = {
        left: LANDING_STEPS,
        end: subscribeMotion({
          level: "full",
          baseMs: LANDING_MS / LANDING_STEPS,
          onTick: () => {
            if (landing.current === undefined || (landing.current.left -= 1) === 0) endLanding();
            if (viewportRef.current !== null) inkRootOf(viewportRef.current).onRender?.();
          },
        }),
      };
    drawSoon();
  };
  // The picture for the wheel comes at once, as the one for a key. A line to another computer may not carry that.
  const { paintPending } = useStdout();
  const painter = useRef<ReturnType<typeof createKeyPainter> | undefined>(undefined);
  const wheelRef = useRef<WheelRows | undefined>(undefined);
  const sideRef = useRef<RightSide | undefined>(undefined);
  // Also while a page stands in the place of the chat, so the root is asked that the chat was hooked to.
  const side = (sideRef.current ??= new RightSide(() => hooked.current?.repaint()));
  const { rightSide } = input;
  // It is in the picture that this drawing makes: see above.
  useInsertionEffect(() => {
    side.take(enabled ? rightSide : undefined);
  });
  const wheel = (wheelRef.current ??= new WheelRows(
    (moved) => {
      scroll.scrollBy(moved);
      drawSoon();
      if (process.env.SSH_CONNECTION === undefined && process.env.SSH_TTY === undefined)
        (painter.current ??= createKeyPainter(() => void paintPending("soon"))).keyCame();
    },
    () => windowRows().rows,
  ));
  const rowsRef = useRef<ChatRows | undefined>(undefined);
  const rows = (rowsRef.current ??= new ChatRows({
    ownMessage: () => (ownMessage() === undefined ? undefined : windowRows().top),
    below: newsRow,
    goToOwnMessage: () => goToOwnMessage("up"),
    goToEnd: () => toLatest(),
    bar: () => paintedBar.current,
    goToPart: (part) => {
      scroll.toPart(part);
      drawSoon();
    },
  }));
  const searched = useRef(messages);
  searched.current = messages;
  // The row that is covered is beyond the edge for the marks: held there, the chat scrolls on.
  const selection = (selectionRef.current ??= new ChatSelection({
    pointAt: (row) => scroll.pointAt(row + coveredRows()),
    window: () => {
      const { top, rows: height } = windowRows(),
        covered = coveredRows();
      return { top: top + covered, rows: Math.max(0, height - covered) };
    },
    drawn: () => scroll.drawnIds(),
    textOf: (id, within) => {
      const box = boxOf(id);
      return box === undefined ? undefined : drawnRows(box, within);
    },
    rawTextOf: (id) => searched.current.find((m) => m.id === id)?.text,
    order: (id) => scroll.order(id),
    between: (from, to) => scroll.between(from, to),
    scrollBy: (rows) => {
      const moved = scroll.scrollBy(rows);
      drawSoon();
      return moved;
    },
    hold: (held) => {
      scroll.hold(held, false, true);
      if (!held) drawSoon();
    },
    foundMoved: (from, to) => {
      find.moved(from, to);
    },
    foundLost: () => {
      queueMicrotask(() => find.rowsChanged());
    },
    rests: (isResting) => {
      if (scroll.rest(isResting)) drawSoon();
    },
    repaint: () => {
      if (viewportRef.current !== null) inkRootOf(viewportRef.current).onRender?.();
    },
    copy: (text) => outside.current.copy(text),
    copyOnSelect: () => outside.current.copyOnSelect !== false,
    said: (word) => outside.current.copySaid(word),
    columns: () => outside.current.columns,
    linkAt: (id, row, col, onScreen) => {
      const box = outside.current.opensNow?.() === false ? undefined : boxOf(id);
      return box === undefined || screenRow(box) + row !== onScreen ? undefined : linkAt(box, row, col);
    },
    open: (address) => outside.current.open?.(address) === true,
    onPressLink: (address) => outside.current.onPressLink?.(address),
  }));
  const find = (findRef.current ??= new ChatFind({
    messages: () => searched.current,
    ids: () => scroll.ids(),
    textOf: (id) => {
      const box = scroll.drawnIds().includes(id) ? boxOf(id) : undefined;
      return box === undefined ? undefined : drawnRows(box);
    },
    lastSeen: () => scroll.pointAt((viewportRef.current?.yogaNode?.getComputedHeight() ?? 1) - 1),
    show: (id, row) => {
      const isSeen = scroll.show(id, row, coveredRows());
      drawSoon();
      return isSeen;
    },
    remember: () => {
      const back = scroll.remember();
      return () => {
        back();
        drawSoon();
      };
    },
    hold: (held, stays) => {
      scroll.hold(held, stays);
      drawSoon();
    },
    mark: (from, to) => {
      selection.showFound(from, to);
    },
  }));
  // In another width or layout key, preserve the content-addressed scroll anchor across reflows.
  const markedLayout = useRef(`${columns}:${effectiveLayoutKey}`);
  if (markedLayout.current !== `${columns}:${effectiveLayoutKey}`) {
    markedLayout.current = `${columns}:${effectiveLayoutKey}`;
    const currentAnchor = materializeAnchor();
    if (currentAnchor !== undefined && !scroll.atEnd) {
      pendingReanchorRef.current = currentAnchor;
    }
    selection.clear();
    wasLaidOutAnew.current = true;
  }
  const barLayout = useRef(`${columns}:${windowHeight}:${effectiveLayoutKey}`);
  if (barLayout.current !== `${columns}:${windowHeight}:${effectiveLayoutKey}`) {
    barLayout.current = `${columns}:${windowHeight}:${effectiveLayoutKey}`;
    rows.clear();
  }

  // At the end of the chat a place that was found is held there again: what is written now would push it out.
  const findPlaced = (): void => {
    if (!find.isOpen) return;
    if (wasLaidOutAnew.current) {
      wasLaidOutAnew.current = false;
      queueMicrotask(() => find.rowsChanged());
    }
    scroll.hold(true);
    find.placed();
  };
  /** The row the column was put to; undefined where the window holds it at its end. A new column stands at no row yet. */
  const placedAt = useRef<{ readonly column: DOMElement; readonly top: number | undefined } | undefined>(undefined);
  const stepsPlace = useRef(new StepsPlace()).current;
  const placeColumn = (layout: () => void): void => {
    layout();
    const viewport = viewportRef.current?.yogaNode;
    const column = contentRef.current;
    const found = stepsIn(liveRef.current);
    const resetSteps = (): void => {
      if (found !== undefined && stepsPlace.put(found.box, 0)) layout();
    };
    if (viewport === undefined || column?.yogaNode === undefined) {
      // A page takes the place of the chat while the live block stays: put the steps back so they do not stand over it.
      resetSteps();
      return;
    }
    const free = viewport.getComputedHeight();
    if (free < 1) {
      // A card takes the whole window: the steps stand where they are laid out, or they would stand over it.
      resetSteps();
      return;
    }
    const boxes = column.childNodes.filter((node) => node.nodeName === "ink-box");
    const ids = shown.current.visible.map((message) => message.id);
    const item = (id: string, node: (typeof boxes)[number] | undefined): DrawnItem | undefined => {
      if (node?.yogaNode === undefined) return undefined;
      const first = (node as DOMElement).childNodes.find((child): child is DOMElement => child.nodeName === "ink-box");
      return {
        id,
        top: node.yogaNode.getComputedTop(),
        rows: node.yogaNode.getComputedHeight(),
        above: first?.yogaNode?.getComputedTop(),
        hasEdge: first !== undefined && beginsWithEdge(first),
      };
    };
    const drawn = [...ids.map((id, at) => item(id, boxes[at])), item(RUNNING_ANSWER, boxes.at(-1))].filter(
      (one) => one !== undefined,
    );
    if (drawn.length !== ids.length + 1) {
      resetSteps();
      return;
    }
    const columnRows = column.yogaNode.getComputedHeight();
    // Read aloud the place says nothing, and every row that moves is said again.
    const steps = outside.current.isRead ? undefined : found;
    const live = {
      rows: liveRef.current?.yogaNode?.getComputedHeight() ?? 0,
      window: windowHeight,
      hasSteps: steps !== undefined,
      hasWords: steps?.words !== undefined,
      firstWords: (id: string) => {
        const box = boxOf(id);
        return box === undefined ? undefined : firstWordsRow(box);
      },
    };
    const place = (): number => scroll.layout(drawn, columnRows, free, live);
    let top = place();

    // Content-addressed re-anchor after terminal resize reflow, history prepend, or inline disclosure toggle.
    const pendingAnchor = pendingReanchorRef.current;
    if (pendingAnchor !== undefined) {
      const targetItem = drawn.find((entry) => entry.id === pendingAnchor.messageId);
      if (targetItem !== undefined) {
        const targetBox = boxOf(pendingAnchor.messageId);
        const targetDrawn = targetBox === undefined ? undefined : drawnRows(targetBox);
        const resolvedRow = resolveTranscriptAnchorRow(pendingAnchor, targetDrawn, targetItem.rows);
        pendingReanchorRef.current = undefined;
        // Align the anchored logical line smoothly at the top reading offset.
        const currentPoint = scroll.pointAt(coveredRows());
        if (currentPoint !== undefined && (currentPoint.id !== pendingAnchor.messageId || currentPoint.row !== resolvedRow)) {
          scroll.show(pendingAnchor.messageId, resolvedRow, coveredRows());
          top = place();
        }
      }
    }

    // An answer that is written has got another form above marked words: they stay where they are on the screen.
    const moved = selection.stay();
    if (moved !== 0 && !scroll.atEnd) {
      scroll.follow(moved);
      top = place();
    }
    isCutAbove.current = top < 0;
    // At the end the window holds the column at its last row by itself. A second layout of a long answer for each of its
    // lines would cost as much as the first. A chat that is lower than the window stands at its top, and one that keeps rows empty above them.
    const wanted = scroll.atEnd && top < 0 && top === free - columnRows ? undefined : top;
    if (wanted !== (placedAt.current?.column === column ? placedAt.current.top : undefined)) {
      placedAt.current = { column, top: wanted };
      column.yogaNode.setPosition(YOGA_EDGE_TOP, wanted);
      layout();
    }
    if (found !== undefined) {
      // Only where nothing else stands between the chat and them. One row stays empty above them, as it does below the chat.
      const from = windowRows().top,
        height = free,
        end = top + columnRows;
      const isBelowChat = steps !== undefined && screenRow(found.box) + stepsPlace.upOf(found.box) === from + height + 1;
      if (stepsPlace.put(found.box, isBelowChat && end < free ? height - end : 0)) layout();
      scroll.wordsStandAt(steps?.words === undefined ? undefined : screenRow(steps.words) - from);
    }
    if (drawWholeStarOnly((box) => windowRows().top + free - screenRow(box))) layout();
    selection.placed();
    findPlaced();
    refreshAnchor();
    // The running answer grows without the App: when its beginning is news, or was seen, the way back says so.
    if (scroll.isUp !== shown.current.isUp || scroll.saysNews !== shown.current.saysNews) drawSoon();
    noteNews();
  };
  const placeRef = useRef(placeColumn);
  placeRef.current = placeColumn;

  useLayoutEffect(() => {
    if (!enabled) return;
    const root = viewportRef.current === null ? undefined : inkRootOf(viewportRef.current);
    const layout = root?.onComputeLayout;
    if (hooked.current === undefined && root !== undefined && layout !== undefined) {
      const placed = (): void => placeRef.current(layout);
      root.onComputeLayout = placed;
      // The right side comes last: nothing is painted over it, and no row of the chat is measured with it.
      root.onRows = (output) => side.paint(withRows(selection.paint(output)), outside.current);
      hooked.current = {
        repaint: () => root.onRender?.(),
        remove: () => {
          selection.end();
          endLanding();
          delete root.onRows;
          if (root.onComputeLayout === placed) root.onComputeLayout = layout;
        },
      };
      draw(); // the frame before this one was not measured
      return;
    }
    // The real heights can ask for more messages than were drawn.
    const next = scroll.window();
    if (next.start >= start && next.end <= end) return;
    if (chain.current === 0) queueMicrotask(() => {
      chain.current = 0;
    });
    if (chain.current >= MAX_MEASURE_RENDERS_PER_CHAIN) return;
    chain.current += 1;
    draw();
  });
  const toLatest = (): void => {
    wheel.settle();
    anchorPointRef.current = undefined;
    anchorDirtyRef.current = false;
    anchorRef.current = undefined;
    pendingReanchorRef.current = undefined;
    scroll.toEnd();
    drawSoon();
  };
  useLayoutEffect(
    () => () => {
      wheelRef.current?.forget();
      side.stop();
      painter.current?.stop();
      painter.current = undefined;
      hooked.current?.remove();
      hooked.current = undefined;
    },
    [],
  );

  const selectMode: TranscriptSelectModeController = {
    isActive: () => selection.isSelectMode,
    mode: () => selection.selectModeKind,
    state: () => selection.selectModeState(),
    enter: (kind) => selection.enterSelectMode(kind),
    exit: () => selection.exitSelectMode(),
    yank: () => selection.yankSelectMode(),
    handleKey: (ch, key) => selection.handleSelectModeKey(ch, key),
  };

  return {
    visible,
    gap,
    viewportRef,
    contentRef,
    atEnd: () => scroll.atEnd,
    anchor: () => materializeAnchor(),
    scrollToAnchor,
    expandedPartIds,
    togglePartExpanded,
    setPartExpanded,
    isPartExpanded: (id: string) => expandedRef.current.has(id),
    scrollBy: (rows) => {
      scroll.scrollBy(rows);
      drawSoon();
    },
    wheelBy: (rows, isUsual) => {
      side.wheelCame();
      wheel.add(rows, isUsual);
    },
    page: (direction) => {
      wheel.settle();
      // The own message and the empty row below it, at the newest line also the rows that the name of Omega took.
      const hasRoom = scroll.rows >= APART_FROM_ROWS;
      const above =
        isRead || scroll.rows < OWN_MESSAGE_FROM_ROWS
          ? 0
          : Math.max(coveredRows(), 1 + (hasRoom && pictureRows.current >= AIR_BELOW_OWN_FROM ? 1 : 0));
      scroll.page(direction, above);
      drawSoon();
    },
    toOwnMessage: goToOwnMessage,
    clicked: (event) => {
      wheel.give();
      const isOurs = side.mouse(event, outside.current.opensNow?.() !== false) || rows.mouse(event);
      if (isOurs) selection.clear();
      return isOurs;
    },
    openerAt: (row, col) => {
      const { top, rows: high } = windowRows();
      const line = row - 1 - top;
      if (!enabled || line < coveredRows() || line >= high || outside.current.opensNow?.() === false) return undefined;
      const point = scroll.pointAt(line);
      const box = point === undefined ? undefined : boxOf(point.id);
      return point === undefined || box === undefined || screenRow(box) + point.row !== row - 1
        ? undefined
        : partAt(box, point.row, col - 1)?.address;
    },
    openers: () => {
      const { top, rows: high } = windowRows();
      return scroll.drawnIds().flatMap((id) => {
        const box = boxOf(id);
        if (box === undefined) return [];
        const from = screenRow(box);
        return partsIn(box).map(({ address, row }) => ({ address, isSeen: from + row >= top + coveredRows() && from + row < top + high }));
      });
    },
    showOpener: (address) => {
      for (const id of scroll.drawnIds()) {
        const box = boxOf(id);
        const here = box === undefined ? undefined : partsIn(box).find((one) => one.address === address);
        if (here === undefined) continue;
        scroll.show(id, here.row, coveredRows());
        drawSoon();
        return;
      }
    },
    keepPlace: () => {
      if (!scroll.atEnd) return;
      wheel.settle();
      scroll.hold(true);
      scroll.hold(false, true);
      drawSoon();
    },
    toLatest,
    toOldest: () => {
      wheel.settle();
      scroll.scrollBy(TOP_ROWS);
      drawSoon();
    },
    scrollToBottom: toLatest,
    hasNewBelow: () => enabled && scroll.saysNews,
    unreadBelowCount,
    remember: () => {
      const savedAnchor = materializeAnchor();
      const back = scroll.remember();
      return () => {
        wheel.settle();
        anchorPointRef.current = undefined;
        anchorDirtyRef.current = false;
        anchorRef.current = savedAnchor;
        pendingReanchorRef.current = savedAnchor;
        back();
        drawSoon();
      };
    },
    drawn: (id = RUNNING_ANSWER) => {
      const box = boxOf(id);
      return box === undefined ? undefined : withoutMargin(forTerminal(drawNode(box)), marginOf(outside.current.columns));
    },
    find,
    selectMode,
    selection,
  };
}
