import { stripVTControlCharacters } from "node:util";
import { drawNode, useStdout, type DOMElement } from "ink";
import { useInsertionEffect, useLayoutEffect, useReducer, useRef, type RefObject } from "react";
import { ChatFind } from "./chat-find.js";
import { ChatSelection } from "./chat-selection.js";
import { forTerminal } from "./answer-files.js";
import { drawWholeStarOnly } from "./components/StartStar.js";
import { drawnRows, linkAt, withoutMargin } from "./drawn-text.js";
import { behindThing, firstWholeRow, seenRow, type SeenRow } from "./above-card.js";
import { barColumn, marginOf, namesHang } from "./page.js";
import { RightSide, type RightSideInput } from "./right-side.js";
import { ChatRows, type PaintedBar } from "./chat-rows.js";
import { ChatScroll, RUNNING_ANSWER, type DrawnItem } from "./fullscreen-scroll.js";
import { YOGA_EDGE_TOP } from "./live-region-cap.js";
import { subscribeMotion, type MotionLevel } from "./motion.js";
import type { MouseButtonEvent } from "./mouse.js";
import { AIR_BELOW_OWN_FROM, APART_FROM_ROWS, drawNews, drawOmegasName, drawOwnMessage, hasBarColumn, isNamed, LANDING_MS, LANDING_STEPS, lighter, OWN_MESSAGE_FROM_ROWS, thumbOf, withBar, withOmegasName, type WaysDown } from "./scroll-rows.js";
import type { TuiTheme } from "./theme.js";
import type { TuiMessage } from "./types.js";
import { createKeyPainter } from "./key-painter.js";
import { firstWordsRow, stepsIn, StepsPlace } from "./steps-place.js";
import { WheelRows } from "./wheel-step.js";

/**
 * Renders that a new height may ask for in one synchronous commit chain. A settled layout needs one or two; React
 * aborts the whole app at 50 nested updates.
 */
const MAX_MEASURE_RENDERS_PER_CHAIN = 8;
/** Far enough up to reach the first message of any transcript (the scroll clamps it). */
const TOP_ROWS = Number.MAX_SAFE_INTEGER / 4;

type BoxRef = RefObject<DOMElement | null>;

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
  /** Opens what stands behind an address that was clicked. False for an address that opens nothing. */
  readonly open?: (address: string) => boolean;
  /** Whether a click opens something at this moment. */
  readonly opensNow?: () => boolean;
  /** What is listed beside the chat where the window has room for it. */
  readonly rightSide?: RightSideInput;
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
  /** Marking with the mouse. */
  readonly selection: { readonly mouse: (event: MouseButtonEvent) => "opened" | "click" | "marking" | "beside"; readonly say: (words: readonly string[], forMs?: number) => void; readonly copySeen: () => boolean; readonly clear: () => void; readonly letGo: () => void; readonly wheel: () => void };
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

/** The first text in a box, in the order of its rows: a name in the margin lies beside them. */
function firstText(node: DOMElement): string | undefined {
  for (const child of node.childNodes) {
    if (child.nodeName === "#text" || child.style.position === "absolute") continue;
    if (child.nodeName === "ink-text") return child.childNodes.map((text) => (text.nodeName === "#text" ? text.nodeValue : "")).join("");
    const text = firstText(child);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** A surface begins with an edge (components/surface/AirRow.tsx): a row of half signs, or of blanks on its colour. */
const beginsWithEdge = (box: DOMElement): boolean => /^(?:▄+| {2,})$/u.test(firstText(box) ?? "");

const EMPTY: readonly TuiMessage[] = [];

/**
 * The scrolling chat of the full screen. `ChatScroll` holds the place; here it meets the layout: Ink calls
 * `onComputeLayout` of its root for every commit before it paints, so every frame is put to its place with the heights
 * it really has, also when only the running answer grew and the App did not render.
 */
export function useFullscreenTranscript(input: FullscreenTranscriptInput): FullscreenTranscript {
  const { enabled, messages, columns, layoutKey, fallbackViewportRows, windowHeight, boxRef, liveRef, theme, isRead, motion, waysDown, copy, copySaid } = input;
  const viewportRef = useRef<DOMElement | null>(null);
  const contentRef = useRef<DOMElement | null>(null);
  const scrollRef = useRef<ChatScroll | undefined>(undefined);
  const selectionRef = useRef<ChatSelection | undefined>(undefined);
  const scroll = (scrollRef.current ??= new ChatScroll(Math.max(3, fallbackViewportRows), (id) => { selectionRef.current?.renamed(RUNNING_ANSWER, id); findRef.current?.renamed(RUNNING_ANSWER, id); }));
  const findRef = useRef<ChatFind | undefined>(undefined);
  const [, draw] = useReducer((frame: number) => frame + 1, 0);
  const drawAsked = useRef(false);
  const hooked = useRef<{ readonly remove: () => void; readonly repaint: () => void } | undefined>(undefined);
  const chain = useRef(0);
  const wasLaidOutAnew = useRef(false);

  if (enabled) scroll.setMessages(messages, columns, layoutKey);
  /** The messages of the last picture with nothing new below it. */
  const nothingNewIn = useRef(messages);
  const noteNews = (): void => { if (!scroll.saysNews) nothingNewIn.current = searched.current; };
  const unreadBelowCount = (): number => {
    if (!enabled || !scroll.saysNews) return 0;
    const known = new Set(nothingNewIn.current.map(({ id }) => id));
    let count = 0;
    for (let at = searched.current.length - 1; at >= 0 && !known.has(searched.current[at]!.id); at -= 1) {
      const { role, text, failedTurn, trouble } = searched.current[at]!;
      if ((role === "assistant" && text.trim() !== "") || failedTurn !== undefined || trouble !== undefined) count += 1;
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
  useInsertionEffect(() => { shown.current = { start, end, gap, visible, isUp, atEnd, saysNews }; });

  /** Whether the boxes that are there hold all that is seen now, and nobody who draws the App has to know more than it knew. */
  const isAllDrawn = (): boolean => {
    const { current: was } = shown;
    const now = scroll.window();
    return now.start >= was.start && now.end <= was.end && now.gap === was.gap && scroll.isUp === was.isUp && scroll.atEnd === was.atEnd && scroll.saysNews === was.saysNews;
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

  const outside = useRef({ copy, copySaid, columns, theme, isRead, motion, open: input.open, opensNow: input.opensNow });
  outside.current = { copy, copySaid, columns, theme, isRead, motion, open: input.open, opensNow: input.opensNow };
  const boxOf = (id: string): DOMElement | undefined => {
    const boxes = (contentRef.current?.childNodes ?? []).filter((node): node is DOMElement => node.nodeName === "ink-box");
    return id === RUNNING_ANSWER ? boxes.at(-1) : boxes[shown.current.visible.findIndex((message) => message.id === id)];
  };
  /** The rows of the terminal in which the chat stands. */
  const windowRows = (): { readonly top: number; readonly rows: number } =>
    viewportRef.current === null ? { top: 0, rows: 0 } : { top: screenRow(viewportRef.current), rows: viewportRef.current.yogaNode?.getComputedHeight() ?? 0 };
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
  /** So many rows of the text gave way to the name of Omega in the last picture, where that has no margin to stand in. */
  const underName = useRef(0);
  /** The first rows of the window that are not the text itself. */
  const coveredRows = (): number => {
    const message = ownMessage();
    return (message === undefined ? 0 : hasAirBelowOwn(message) ? 2 : 1) + underName.current;
  };
  /** The upper edge goes through the chat. */
  const isCutAbove = useRef(false);
  /** Where the person wrote first and last: what stands behind is Omega's. */
  const written = useRef<{ readonly of: readonly TuiMessage[]; readonly first: number; readonly last: number }>({ of: EMPTY, first: -1, last: -1 });
  const whereWritten = (): { readonly first: number; readonly last: number } => {
    const of = searched.current;
    if (written.current.of !== of) {
      let last = of.length - 1;
      while (last >= 0 && of[last]!.role !== "user") last -= 1;
      written.current = { of, first: of.findIndex(({ role }) => role === "user"), last };
    }
    return written.current;
  };
  /** The row for the line about a new message: the empty one right above the message box, so nothing moves when it comes. */
  const newsRow = (): number | undefined => (enabled && scroll.saysNews && boxRef.current !== null ? screenRow(boxRef.current) : undefined);
  /** The rows of the last picture and what stands in them: nearly all of them stand there again. */
  const looked = useRef<Map<string, SeenRow>>(new Map());
  /**
   * The first rows of the chat below the own message: nothing of a surface without a word of it, above a card only whole things, and the name
   * of Omega at the first words that one sees of its part. Further up (`isFurtherUp`) only the text moves: nothing is left out, and the name
   * stands in one row for as long as what Omega said goes by below it.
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
    const { columns: width, theme: colours } = outside.current;
    const { first: firstOwn, last: lastOwn } = whereWritten();
    const wordsFrom = (row: number): number => seen.findIndex(({ hasWords }, at) => at >= row && hasWords);
    /** The place of what Omega said there, where no name says yet that it did. */
    const unnamed = (row: number): number | undefined => {
      const at = row < 0 ? -1 : scroll.order(scroll.pointAt(row)?.id ?? "");
      return firstOwn < 0 || at <= firstOwn || searched.current[at]?.role === "user" || isNamed(painted[row]!, width) ? undefined : at;
    };
    const hangs = namesHang(width);
    let first = isFurtherUp ? covered : firstWholeRow(seen, covered, isWhole);
    let words = wordsFrom(first);
    let at = unnamed(words);
    /** Where the thing with these words begins, and the rows of the name above it: before a surface an empty one, too. */
    const beginOf = (row: number): number => {
      let begins = row;
      while (seen[row]!.isFilled && begins > first && seen[begins - 1]!.isFilled) begins -= 1;
      return begins;
    };
    const rowsOfName = (row: number): number => (seen[row]!.isFilled ? 2 : 1);
    /** Nothing but an empty row and the name stands above these words in their message, and before it the person wrote: here the answer begins. */
    const beginsPart = (row: number): boolean => {
      const point = scroll.pointAt(row);
      // Steps, a table and code have an empty row below the name.
      const air = row > 0 && !seen[row - 1]!.hasWords && !seen[row - 1]!.isFilled && !seen[row]!.isFilled ? 1 : 0;
      return point !== undefined && point.row <= 1 + rowsOfName(row) + air && searched.current[scroll.order(scroll.pointAt(row - point.row - 1)?.id ?? "")]?.role === "user";
    };
    /** Whether words of Omega stand from this row on, before the person's next message. */
    const hasMoreWords = (row: number): boolean => {
      for (let below = row; below < painted.length; below += 1) {
        const message = searched.current[scroll.order(scroll.pointAt(below)?.id ?? "")];
        if (message?.role === "user") return false;
        if ((seen[below] ?? seenRow(painted[below]!)).hasWords) return true;
      }
      return false;
    };
    // Above a card the name takes no row out of a thing: that thing goes, too.
    const missing = at === undefined || !isWhole || hangs || beginsPart(words) ? 0 : rowsOfName(words) - (beginOf(words) - covered);
    const next = missing > 0 ? behindThing(seen, words) : undefined;
    if (next !== undefined) {
      first = next;
      words = wordsFrom(first);
      at = unnamed(words);
    }
    lines.fill("", from + covered, from + first);
    if (at === undefined) return;
    const isDone = !waysDown.current.escStops || at < lastOwn;
    if (isFurtherUp) {
      // The end of a message of the person can still stand in that row: it is not Omega's.
      if (searched.current[scroll.order(scroll.pointAt(covered)?.id ?? "")]?.role === "user") return;
      if (hangs) lines[from + covered] = withOmegasName(lines[from + covered]!, width, colours, isDone);
      // The empty row below the own message has it, so it hides no text. Where that row is not there, the own message alone says whose turn it is.
      else if (covered > 1) lines[from + covered - 1] = drawOmegasName(width, colours, isDone, !beginsPart(words));
      return;
    }
    if (hangs) {
      lines[from + words] = withOmegasName(lines[from + words]!, width, colours, isDone);
      return;
    }
    const begins = beginOf(words);
    const isBegin = beginsPart(words);
    // The name then takes the empty row above them. Where there is none the words are worth more: a name over them would hide the answer.
    const nameAt = isBegin ? covered - 1 : Math.max(covered, begins - rowsOfName(words));
    if (isBegin && covered < 2) return;
    // In a window of few rows the text itself is worth more than the name.
    if (nameAt >= begins && painted.length < APART_FROM_ROWS) return;
    const isTight = seen[words]!.isFilled && nameAt + 1 >= begins;
    const taken = nameAt + (isTight ? 1 : 0);
    // Nor does it take the last words of an answer: nothing of Omega's would stand below it.
    if (taken >= words && !hasMoreWords(taken + 1)) return;
    lines[from + nameAt] = drawOmegasName(width, colours, isDone, !isBegin);
    if (isTight) lines[from + nameAt + 1] = "";
    underName.current = Math.max(0, nameAt + (isTight ? 2 : 1) - begins);
  };
  /** Both are painted into the finished picture. The own message changes only with the message, the width, the colours and the mouse. */
  const paintedBar = useRef<PaintedBar | undefined>(undefined);
  const ownRow = useRef<{ readonly of: readonly unknown[]; readonly row: string } | undefined>(undefined);
  const withRows = (picture: string): string => {
    const message = ownMessage();
    const newsAt = newsRow();
    const { isUp: isFurtherUp } = shown.current;
    [underName.current, paintedBar.current] = [0, undefined];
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
        ownRow.current = { of, row: drawOwnMessage({ text: message.text, columns: width, theme: colours, hasMouse: ways.hasMouse, hasKeys: ways.hasKeys }) };
      lines[from] = ownRow.current.row;
      if (hasAirBelowOwn(message) && from + 1 < from + high && from + 1 < lines.length) lines[from + 1] = "";
    }
    // A button that is held at the newest line keeps the chat there: that is not further up, and the name stays where it is.
    if (isCutAbove.current && !isHeard) dressTop(lines, painted, from, isFurtherUp && !scroll.isHeldByHand);
    const here = landing.current === undefined ? undefined : scroll.ownMessageHere();
    if (here !== undefined) {
      const { top } = windowRows();
      for (let row = top; row < Math.min(top + here.rows, lines.length); row += 1) lines[row] = lighter(lines[row]!, colours, landing.current!.left / LANDING_STEPS);
    }
    if (newsAt !== undefined && newsAt >= 0 && newsAt < lines.length && stripVTControlCharacters(lines[newsAt] ?? "").trim() === "")
      lines[newsAt] = drawNews(width, colours);
    const place = !isFurtherUp || isHeard || !hasBarColumn(width) ? undefined : scroll.placeInAll();
    const thumb = place === undefined ? undefined : thumbOf(place, high);
    if (thumb !== undefined) {
      const column = barColumn(width);
      paintedBar.current = { column, top: from, rows: high, ...thumb };
      for (let row = 0; row < high; row += 1) lines[from + row] = withBar(lines[from + row]!, column + 1, colours, row >= thumb.from && row < thumb.to);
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
  useInsertionEffect(() => { side.take(enabled ? rightSide : undefined); });
  const wheel = (wheelRef.current ??= new WheelRows((moved) => {
    scroll.scrollBy(moved);
    drawSoon();
    if (process.env.SSH_CONNECTION === undefined && process.env.SSH_TTY === undefined) (painter.current ??= createKeyPainter(() => void paintPending("soon"))).keyCame();
  }, () => windowRows().rows));
  const rowsRef = useRef<ChatRows | undefined>(undefined);
  const rows = (rowsRef.current ??= new ChatRows({
    ownMessage: () => (ownMessage() === undefined ? undefined : windowRows().top),
    below: newsRow,
    goToOwnMessage: () => goToOwnMessage("up"),
    goToEnd: () => toLatest(),
    bar: () => paintedBar.current,
    goToPart: (part) => { scroll.toPart(part); drawSoon(); },
  }));
  // The row that is covered is beyond the edge for the marks: held there, the chat scrolls on.
  const selection = (selectionRef.current ??= new ChatSelection({
    pointAt: (row) => scroll.pointAt(row + coveredRows()),
    window: () => { const { top, rows: height } = windowRows(), covered = coveredRows(); return { top: top + covered, rows: Math.max(0, height - covered) }; },
    drawn: () => scroll.drawnIds(),
    textOf: (id, within) => { const box = boxOf(id); return box === undefined ? undefined : drawnRows(box, within); },
    order: (id) => scroll.order(id),
    between: (from, to) => scroll.between(from, to),
    scrollBy: (rows) => { const moved = scroll.scrollBy(rows); drawSoon(); return moved; },
    hold: (held) => { scroll.hold(held, false, true); if (!held) drawSoon(); },
    foundMoved: (from, to) => { find.moved(from, to); },
    foundLost: () => { queueMicrotask(() => find.rowsChanged()); },
    rests: (isResting) => { if (scroll.rest(isResting)) drawSoon(); },
    repaint: () => { if (viewportRef.current !== null) inkRootOf(viewportRef.current).onRender?.(); },
    copy: (text) => outside.current.copy(text),
    said: (word) => outside.current.copySaid(word),
    columns: () => outside.current.columns,
    linkAt: (id, row, col, onScreen) => { const box = outside.current.opensNow?.() === false ? undefined : boxOf(id); return box === undefined || screenRow(box) + row !== onScreen ? undefined : linkAt(box, row, col); },
    open: (address) => outside.current.open?.(address) === true,
  }));
  const searched = useRef(messages);
  searched.current = messages;
  const find = (findRef.current ??= new ChatFind({
    messages: () => searched.current,
    ids: () => scroll.ids(),
    textOf: (id) => { const box = scroll.drawnIds().includes(id) ? boxOf(id) : undefined; return box === undefined ? undefined : drawnRows(box); },
    lastSeen: () => scroll.pointAt((viewportRef.current?.yogaNode?.getComputedHeight() ?? 1) - 1),
    show: (id, row) => { const isSeen = scroll.show(id, row, coveredRows()); drawSoon(); return isSeen; },
    remember: () => { const back = scroll.remember(); return () => { back(); drawSoon(); }; },
    hold: (held, stays) => { scroll.hold(held, stays); drawSoon(); },
    mark: (from, to) => { selection.showFound(from, to); },
  }));
  // In another width the same rows hold other words.
  const markedLayout = useRef(`${columns}:${layoutKey}`);
  if (markedLayout.current !== `${columns}:${layoutKey}`) { markedLayout.current = `${columns}:${layoutKey}`; selection.clear(); wasLaidOutAnew.current = true; }
  const barLayout = useRef(`${columns}:${windowHeight}:${layoutKey}`);
  if (barLayout.current !== `${columns}:${windowHeight}:${layoutKey}`) { barLayout.current = `${columns}:${windowHeight}:${layoutKey}`; rows.clear(); }

  // At the end of the chat a place that was found is held there again: what is written now would push it out.
  const findPlaced = (): void => {
    if (!find.isOpen) return;
    if (wasLaidOutAnew.current) { wasLaidOutAnew.current = false; queueMicrotask(() => find.rowsChanged()); }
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
      return { id, top: node.yogaNode.getComputedTop(), rows: node.yogaNode.getComputedHeight(), above: first?.yogaNode?.getComputedTop(), hasEdge: first !== undefined && beginsWithEdge(first) };
    };
    const drawn = [...ids.map((id, at) => item(id, boxes[at])), item(RUNNING_ANSWER, boxes.at(-1))].filter((one) => one !== undefined);
    if (drawn.length !== ids.length + 1) {
      resetSteps();
      return;
    }
    const columnRows = column.yogaNode.getComputedHeight();
    // Read aloud the place says nothing, and every row that moves is said again.
    const steps = outside.current.isRead ? undefined : found;
    const live = {
      rows: liveRef.current?.yogaNode?.getComputedHeight() ?? 0, window: windowHeight, hasSteps: steps !== undefined, hasWords: steps?.words !== undefined,
      firstWords: (id: string) => { const box = boxOf(id); return box === undefined ? undefined : firstWordsRow(box); },
    };
    const place = (): number => scroll.layout(drawn, columnRows, free, live);
    let top = place();
    // An answer that is written has got another form above marked words: they stay where they are on the screen.
    const moved = selection.stay();
    if (moved !== 0 && !scroll.atEnd) { scroll.follow(moved); top = place(); }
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
      const from = windowRows().top, height = free, end = top + columnRows;
      const isBelowChat = steps !== undefined && screenRow(found.box) + stepsPlace.upOf(found.box) === from + height + 1;
      if (stepsPlace.put(found.box, isBelowChat && end < free ? height - end : 0)) layout();
      scroll.wordsStandAt(steps?.words === undefined ? undefined : screenRow(steps.words) - from);
    }
    if (drawWholeStarOnly((box) => windowRows().top + free - screenRow(box))) layout();
    selection.placed();
    findPlaced();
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
      hooked.current = { repaint: () => root.onRender?.(), remove: () => { selection.end(); endLanding(); delete root.onRows; if (root.onComputeLayout === placed) root.onComputeLayout = layout; } };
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
  const toLatest = (): void => { wheel.settle(); scroll.toEnd(); drawSoon(); };
  useLayoutEffect(() => () => {
    wheelRef.current?.forget();
    side.stop();
    painter.current?.stop();
    painter.current = undefined;
    hooked.current?.remove();
    hooked.current = undefined;
  }, []);

  return {
    visible,
    gap,
    viewportRef,
    contentRef,
    atEnd: () => scroll.atEnd,
    scrollBy: (rows) => { scroll.scrollBy(rows); drawSoon(); },
    wheelBy: (rows, isUsual) => { side.wheelCame(); wheel.add(rows, isUsual); },
    page: (direction) => {
      wheel.settle();
      // The own message and the empty row below it, at the newest line also the rows that the name of Omega took.
      const hasRoom = scroll.rows >= APART_FROM_ROWS;
      const above = isRead || scroll.rows < OWN_MESSAGE_FROM_ROWS ? 0 : Math.max(coveredRows(), 1 + (hasRoom && pictureRows.current >= AIR_BELOW_OWN_FROM ? 1 : 0));
      scroll.page(direction, above);
      drawSoon();
    },
    toOwnMessage: goToOwnMessage,
    clicked: (event) => { wheel.give(); const isOurs = side.mouse(event, outside.current.opensNow?.() !== false) || rows.mouse(event); if (isOurs) selection.clear(); return isOurs; },
    toLatest,
    toOldest: () => { wheel.settle(); scroll.scrollBy(TOP_ROWS); drawSoon(); },
    scrollToBottom: toLatest,
    hasNewBelow: () => enabled && scroll.saysNews,
    unreadBelowCount,
    remember: () => { const back = scroll.remember(); return () => { wheel.settle(); back(); drawSoon(); }; },
    drawn: (id = RUNNING_ANSWER) => { const box = boxOf(id); return box === undefined ? undefined : withoutMargin(forTerminal(drawNode(box)), marginOf(outside.current.columns)); },
    find,
    selection,
  };
}
