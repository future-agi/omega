import { measureElement, type DOMElement } from "ink";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MIN_LIVE_BLOCK_ROWS } from "./live-viewport.js";
import { EMPTY_FULLSCREEN_WINDOW, fullscreenWindow, rowsNewerThan, type FullscreenWindow } from "./fullscreen-scroll.js";
import type { TuiMessage } from "./types.js";

/** Rows one mouse-wheel notch scrolls (the common terminal convention). */
export const FULLSCREEN_WHEEL_ROWS = 3;
/** Rows a page keeps from the previous page, so reading across PageUp/PageDown never loses the thread. */
const PAGE_OVERLAP_ROWS = 2;
/**
 * Measurement-driven re-renders allowed in one synchronous commit chain. A settled layout needs one or
 * two; React aborts the whole app at 50 nested updates, so a layout that kept changing what it measures
 * must stop re-rendering long before that and let the next ordinary render pick the numbers up.
 */
const MAX_MEASURE_RENDERS_PER_CHAIN = 8;
/** Far enough up to reach the first message of any transcript (the window clamps it). */
const TOP_ROWS = Number.MAX_SAFE_INTEGER / 4;

/**
 * Where the view is: `rows` up from the bottom of the `anchorId` message (the newest one when the scroll
 * began), so messages appended below it never move what is being read. No anchor means pinned to the newest line.
 */
interface ScrollPosition {
  readonly rows: number;
  readonly anchorId?: string;
  /** Set by a scroll made while a turn squeezed the viewport below its minimum: the turn's end snaps to the newest line. */
  readonly blind?: true;
}
const LATEST: ScrollPosition = { rows: 0 };

type BoxRef = RefObject<DOMElement | null>;

export interface FullscreenTranscriptInput {
  readonly enabled: boolean;
  readonly messages: readonly TuiMessage[];
  readonly columns: number;
  /** Anything else that changes a message's rendered height for the same width (e.g. `/verbose`). */
  readonly layoutKey: string;
  /** Viewport rows assumed until the viewport has been laid out once. */
  readonly fallbackViewportRows: number;
  /** A turn is running (its live block can squeeze the viewport). */
  readonly busy?: boolean;
}

export interface FullscreenTranscript {
  readonly window: FullscreenWindow;
  /** The viewport box: bottom-aligned and clipped (its height is the page size). */
  readonly viewportRef: BoxRef;
  /** The column inside the viewport; one child box per `window.visible` message, in order. */
  readonly contentRef: BoxRef;
  /** Scroll by `rows` (positive = toward older history), clamped. */
  readonly scrollBy: (rows: number) => void;
  /** Scroll one viewport (less a small overlap) toward older (`up`) or newer (`down`) history. */
  readonly page: (direction: "up" | "down") => void;
  /** Jump back to the newest line (a new turn does this). */
  readonly toLatest: () => void;
  /** Jump to the first line of the transcript. */
  readonly toOldest: () => void;
}

/**
 * F35 — the full-screen transcript's scroll state and real-layout feedback. `fullscreenWindow` works from
 * estimates until a message has been laid out; after every commit this measures each rendered message and
 * the viewport, and re-renders once when a height it planned with was wrong, so the scroll range, the
 * "earlier lines" hint, and the slack above the viewport converge on what the terminal really shows.
 */
export function useFullscreenTranscript(input: FullscreenTranscriptInput): FullscreenTranscript {
  const { enabled, messages, columns, layoutKey, fallbackViewportRows, busy = false } = input;
  const viewportRef = useRef<DOMElement | null>(null);
  const contentRef = useRef<DOMElement | null>(null);
  const heights = useRef(new WeakMap<TuiMessage, { readonly key: string; readonly rows: number }>());
  const [position, setPosition] = useState<ScrollPosition>(LATEST);
  // A scroll made while the turn left the viewport (almost) no rows was never seen: when the turn ends,
  // show its answer instead of leaving the newest lines hidden below the view.
  const [wasBusy, setWasBusy] = useState(busy);
  if (wasBusy !== busy) {
    setWasBusy(busy);
    if (!busy && position.blind === true) setPosition(LATEST);
  }
  const [viewportRows, setViewportRows] = useState<number | undefined>(undefined);
  const [, setMeasureGeneration] = useState(0);
  const chainRef = useRef({ renders: 0 });

  const heightKey = `${columns}:${layoutKey}`;
  const view = viewportRows ?? Math.max(3, fallbackViewportRows);
  const heightOf = (message: TuiMessage): number | undefined => {
    const measured = heights.current.get(message);
    return measured?.key === heightKey ? measured.rows : undefined;
  };
  const newer = enabled && position.anchorId !== undefined
    ? rowsNewerThan(messages, position.anchorId, columns, heightOf)
    : { rows: 0, messages: 0 };
  const scrolled = enabled ? fullscreenWindow(messages, view, Math.max(0, position.rows + newer.rows), columns, heightOf) : EMPTY_FULLSCREEN_WINDOW;
  const window = scrolled.offset > 0 && newer.messages > 0 ? { ...scrolled, newMessages: newer.messages } : scrolled;
  // Read by the key and wheel handlers between renders.
  const limitsRef = useRef({ maxOffset: 0, view, anchorId: undefined as string | undefined, newerRows: 0, latestId: undefined as string | undefined, collapsed: false });
  limitsRef.current = {
    maxOffset: window.maxOffset,
    view,
    anchorId: position.anchorId,
    newerRows: newer.rows,
    latestId: messages.at(-1)?.id,
    collapsed: busy && viewportRows !== undefined && viewportRows < MIN_LIVE_BLOCK_ROWS,
  };

  useLayoutEffect(() => {
    if (!enabled) return;
    const content = contentRef.current;
    let changed = false;
    if (content !== null) {
      window.visible.forEach((message, index) => {
        const node = content.childNodes[index];
        if (node === undefined || node.nodeName !== "ink-box") return;
        const rows = measureElement(node as DOMElement).height;
        const known = heights.current.get(message);
        if (known?.key !== heightKey || known.rows !== rows) {
          heights.current.set(message, { key: heightKey, rows });
          changed = true;
        }
      });
    }
    const viewport = viewportRef.current;
    const measuredViewport = viewport !== null ? measureElement(viewport).height : viewportRows;
    if (!changed && measuredViewport === viewportRows) return;
    // The nested commits a layout effect's update triggers all run in this task; a microtask marks its end.
    const chain = chainRef.current;
    if (chain.renders === 0) queueMicrotask(() => { chain.renders = 0; });
    if (chain.renders >= MAX_MEASURE_RENDERS_PER_CHAIN) return;
    chain.renders += 1;
    if (measuredViewport !== viewportRows) setViewportRows(measuredViewport);
    if (changed) setMeasureGeneration((generation) => generation + 1);
  });

  const scrollBy = (rows: number): void => {
    const { maxOffset, anchorId, newerRows, latestId, collapsed } = limitsRef.current;
    setPosition((current) => {
      const below = current.anchorId !== undefined && current.anchorId === anchorId ? newerRows : 0;
      const offset = Math.min(Math.max(0, current.rows + below), maxOffset);
      const next = Math.max(0, Math.min(offset + rows, maxOffset));
      const anchor = current.anchorId ?? latestId;
      if (next === 0 || anchor === undefined) return LATEST;
      return { rows: next - below, anchorId: anchor, ...(collapsed ? { blind: true as const } : {}) };
    });
  };
  return {
    window,
    viewportRef,
    contentRef,
    scrollBy,
    page: (direction) => {
      const step = Math.max(1, limitsRef.current.view - PAGE_OVERLAP_ROWS);
      scrollBy(direction === "up" ? step : -step);
    },
    toLatest: () => setPosition(LATEST),
    toOldest: () => {
      const { latestId, collapsed } = limitsRef.current;
      if (latestId === undefined) return;
      setPosition((current) => ({ rows: TOP_ROWS, anchorId: current.anchorId ?? latestId, ...(collapsed ? { blind: true as const } : {}) }));
    },
  };
}
