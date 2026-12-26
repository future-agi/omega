import { drawNode, type DOMElement } from "ink";
import { useInsertionEffect, useLayoutEffect, useReducer, useRef, type RefObject } from "react";
import { ChatFind } from "./chat-find.js";
import { ChatSelection } from "./chat-selection.js";
import { drawnRows } from "./drawn-text.js";
import { ChatScroll, newBelow, RUNNING_ANSWER, type DrawnItem } from "./fullscreen-scroll.js";
import { YOGA_EDGE_TOP } from "./live-region-cap.js";
import type { MouseButtonEvent } from "./mouse.js";
import type { TuiMessage } from "./types.js";

/** Rows one mouse-wheel notch scrolls (the common terminal convention). */
export const FULLSCREEN_WHEEL_ROWS = 3;
/** Rows a page keeps from the previous page, so reading across PageUp/PageDown never loses the thread. */
const PAGE_OVERLAP_ROWS = 2;
/**
 * Renders that a new height may ask for in one synchronous commit chain. A settled layout needs one or two; React
 * aborts the whole app at 50 nested updates.
 */
const MAX_MEASURE_RENDERS_PER_CHAIN = 8;

type BoxRef = RefObject<DOMElement | null>;

export interface FullscreenTranscriptInput {
  readonly enabled: boolean;
  readonly messages: readonly TuiMessage[];
  readonly columns: number;
  /** Anything else that changes a message's rendered height for the same width (e.g. `/verbose`). */
  readonly layoutKey: string;
  /** Rows of the window assumed until it has been laid out once. */
  readonly fallbackViewportRows: number;
  /** The window with the line below it. Its owner measures it too. */
  readonly regionRef: BoxRef;
  /** Puts marked text on the clipboard; returns the word that says so, and a shorter one for a narrow window. */
  readonly copy: (text: string) => readonly string[];
}

export interface FullscreenTranscript {
  /** The messages to draw, oldest first. */
  readonly visible: readonly TuiMessage[];
  /** Rows to leave between them and the running answer. */
  readonly gap: number;
  /** What is new under a chat that is not at its end; undefined at the end. */
  readonly below: string | undefined;
  /** The window: what stands above or below it is cut off. */
  readonly viewportRef: BoxRef;
  /** The column inside the window: one child box per `visible` message, the gap if there is one, the running answer. */
  readonly contentRef: BoxRef;
  /** Whether the newest row is on the screen. */
  readonly atEnd: () => boolean;
  /** Scroll by `rows` (positive = toward older messages). */
  readonly scrollBy: (rows: number) => void;
  /** Scroll one window (less a small overlap) toward older (`up`) or newer (`down`) messages. */
  readonly page: (direction: "up" | "down") => void;
  /** Jump back to the newest row (a new turn does this). */
  readonly toLatest: () => void;
  /** The rows of a message as it is laid out, without an id of the running answer; undefined when it is not. */
  readonly drawn: (id?: string) => string | undefined;
  /** Finding words in it. */
  readonly find: ChatFind;
  /** Marking with the mouse. */
  readonly selection: { readonly mouse: (event: MouseButtonEvent) => "click" | "marking" | "beside"; readonly copySeen: () => boolean; readonly clear: () => void; readonly letGo: () => void; readonly wheel: () => void };
}

function inkRootOf(node: DOMElement): DOMElement {
  let current = node;
  while (current.parentNode !== undefined) current = current.parentNode;
  return current;
}

/** The row of a box on the screen, counted from 0. */
function screenRow(node: DOMElement): number {
  let row = 0;
  for (let current: DOMElement | undefined = node; current !== undefined; current = current.parentNode) row += current.yogaNode?.getComputedTop() ?? 0;
  return row;
}

const EMPTY: readonly TuiMessage[] = [];

/**
 * The scrolling chat of the full screen. `ChatScroll` holds the place; here it meets the layout: Ink calls
 * `onComputeLayout` of its root for every commit before it paints, so every frame is put to its place with the heights
 * it really has, also when only the running answer grew and the App did not render.
 */
export function useFullscreenTranscript(input: FullscreenTranscriptInput): FullscreenTranscript {
  const { enabled, messages, columns, layoutKey, fallbackViewportRows, regionRef, copy } = input;
  const viewportRef = useRef<DOMElement | null>(null);
  const contentRef = useRef<DOMElement | null>(null);
  const scrollRef = useRef<ChatScroll | undefined>(undefined);
  const selectionRef = useRef<ChatSelection | undefined>(undefined);
  const scroll = (scrollRef.current ??= new ChatScroll(Math.max(3, fallbackViewportRows), (id) => { selectionRef.current?.renamed(RUNNING_ANSWER, id); findRef.current?.renamed(RUNNING_ANSWER, id); }));
  const findRef = useRef<ChatFind | undefined>(undefined);
  const [, draw] = useReducer((frame: number) => frame + 1, 0);
  const drawAsked = useRef(false);
  const hooked = useRef<{ readonly remove: () => void } | undefined>(undefined);
  const chain = useRef(0);
  const wasLaidOutAnew = useRef(false);

  if (enabled) scroll.setMessages(messages, columns, layoutKey);
  const { start, end, gap } = enabled ? scroll.window() : { start: 0, end: 0, gap: 0 };
  const visible = enabled ? messages.slice(start, end) : EMPTY;
  const below = enabled ? newBelow(scroll) : undefined;
  const shown = useRef({ start, end, visible, below });
  // A drawing can be given up for a smaller one that comes first. So this is written when the boxes are really there: such an effect runs
  // before Ink lays them out. Else the old boxes would be taken for the messages of a window that nobody saw.
  useInsertionEffect(() => { shown.current = { start, end, visible, below }; });

  // Many notches in one read are one frame.
  const drawSoon = (): void => {
    if (drawAsked.current) return;
    drawAsked.current = true;
    queueMicrotask(() => {
      drawAsked.current = false;
      if (hooked.current !== undefined) draw();
    });
  };

  const outside = useRef({ copy, columns });
  outside.current = { copy, columns };
  const boxOf = (id: string): DOMElement | undefined => {
    const boxes = (contentRef.current?.childNodes ?? []).filter((node): node is DOMElement => node.nodeName === "ink-box");
    return id === RUNNING_ANSWER ? boxes.at(-1) : boxes[shown.current.visible.findIndex((message) => message.id === id)];
  };
  const selection = (selectionRef.current ??= new ChatSelection({
    pointAt: (row) => scroll.pointAt(row),
    window: () => (viewportRef.current === null ? { top: 0, rows: 0 } : { top: screenRow(viewportRef.current), rows: viewportRef.current.yogaNode?.getComputedHeight() ?? 0 }),
    drawn: () => scroll.drawnIds(),
    textOf: (id) => { const box = boxOf(id); return box === undefined ? undefined : drawnRows(box); },
    order: (id) => scroll.order(id),
    between: (from, to) => scroll.between(from, to),
    scrollBy: (rows) => { const moved = scroll.scrollBy(rows); drawSoon(); return moved; },
    hold: (held) => { scroll.hold(held); if (!held) drawSoon(); },
    repaint: () => { if (viewportRef.current !== null) inkRootOf(viewportRef.current).onRender?.(); },
    copy: (text) => outside.current.copy(text),
    columns: () => outside.current.columns,
  }));
  const searched = useRef(messages);
  searched.current = messages;
  const find = (findRef.current ??= new ChatFind({
    messages: () => searched.current,
    ids: () => scroll.ids(),
    textOf: (id) => { const box = scroll.drawnIds().includes(id) ? boxOf(id) : undefined; return box === undefined ? undefined : drawnRows(box); },
    lastSeen: () => scroll.pointAt((viewportRef.current?.yogaNode?.getComputedHeight() ?? 1) - 1),
    show: (id, row) => { const isSeen = scroll.show(id, row); drawSoon(); return isSeen; },
    remember: () => { const back = scroll.remember(); return () => { back(); drawSoon(); }; },
    hold: (held, stays) => { scroll.hold(held, stays); drawSoon(); },
    mark: (from, to) => { selection.showFound(from, to); },
  }));
  // In another width the same rows hold other words.
  const markedLayout = useRef(`${columns}:${layoutKey}`);
  if (markedLayout.current !== `${columns}:${layoutKey}`) { markedLayout.current = `${columns}:${layoutKey}`; selection.clear(); wasLaidOutAnew.current = true; }

  // At the end of the chat a place that was found is held there again: what is written now would push it out.
  const findPlaced = (): void => {
    if (!find.isOpen) return;
    if (wasLaidOutAnew.current) { wasLaidOutAnew.current = false; queueMicrotask(() => find.rowsChanged()); }
    scroll.hold(true);
    find.placed();
  };
  /** The row the column was put to; undefined where the window holds it at its end. A new column stands at no row yet. */
  const placedAt = useRef<{ readonly column: DOMElement; readonly top: number | undefined } | undefined>(undefined);
  const placeColumn = (layout: () => void): void => {
    layout();
    const region = regionRef.current?.yogaNode;
    const viewport = viewportRef.current?.yogaNode;
    const column = contentRef.current;
    if (region === undefined || viewport === undefined || column?.yogaNode === undefined) return;
    const free = viewport.getComputedHeight();
    if (free < 1) return;
    const boxes = column.childNodes.filter((node) => node.nodeName === "ink-box");
    const ids = shown.current.visible.map((message) => message.id);
    const item = (id: string, node: (typeof boxes)[number] | undefined): DrawnItem | undefined =>
      node?.yogaNode === undefined ? undefined : { id, top: node.yogaNode.getComputedTop(), rows: node.yogaNode.getComputedHeight() };
    const drawn = [...ids.map((id, at) => item(id, boxes[at])), item(RUNNING_ANSWER, boxes.at(-1))].filter((one) => one !== undefined);
    if (drawn.length !== ids.length + 1) return;
    const top = scroll.layout(drawn, column.yogaNode.getComputedHeight(), region.getComputedHeight(), free);
    // At the end the window holds the column at its last row by itself. A second layout of a long answer for each of its
    // lines would cost as much as the first.
    const wanted = scroll.atEnd ? undefined : top;
    if (wanted !== (placedAt.current?.column === column ? placedAt.current.top : undefined)) {
      placedAt.current = { column, top: wanted };
      column.yogaNode.setPosition(YOGA_EDGE_TOP, wanted);
      layout();
    }
    selection.placed();
    findPlaced();
    if (newBelow(scroll) !== shown.current.below) drawSoon();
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
      root.onRows = (output) => selection.paint(output);
      hooked.current = { remove: () => { selection.end(); delete root.onRows; if (root.onComputeLayout === placed) root.onComputeLayout = layout; } };
      draw(); // the frame before this one was not measured
      return;
    }
    // The real heights can ask for more messages than were drawn.
    const next = scroll.window();
    if (next.start >= start && next.end <= end) return;
    if (chain.current === 0) queueMicrotask(() => { chain.current = 0; });
    if (chain.current >= MAX_MEASURE_RENDERS_PER_CHAIN) return;
    chain.current += 1;
    draw();
  });
  useLayoutEffect(() => () => {
    hooked.current?.remove();
    hooked.current = undefined;
  }, []);

  return {
    visible,
    gap,
    below,
    viewportRef,
    contentRef,
    atEnd: () => scroll.atEnd,
    scrollBy: (rows) => { scroll.scrollBy(rows); drawSoon(); },
    page: (direction) => { scroll.page(direction, PAGE_OVERLAP_ROWS); drawSoon(); },
    toLatest: () => { scroll.toEnd(); drawSoon(); },
    drawn: (id = RUNNING_ANSWER) => { const box = boxOf(id); return box === undefined ? undefined : drawNode(box); },
    find,
    selection,
  };
}
