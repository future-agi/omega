import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Box, type DOMElement, Text, Transform, useInput, useStdout } from "ink";
import { prepareRows } from "../ink-rows.js";
import { subscribeMotion } from "../motion.js";
import { STAR_GAP, type StartLook } from "../start-picture.js";
import {
  createStar,
  STAR_CELLS,
  STAR_RESTS_AT,
  STAR_WAITS_AT,
  type Star,
  type StarSize,
} from "../start-star.js";
import { STAR_DRAWING } from "../start-star-data.js";

/**
 * - `comes`: the words stand there and the place is dark. The first screen begins so: nothing waits for the star.
 * - `waits`: a quiet sky, while the chat loads.
 * - `moves`: the dust falls in and becomes the star, then the spark runs round it.
 * - `rests`: the star at rest.
 * - `printed`: the same, for the scrollback, where it has to be there at once.
 * - `away`: a question needs its rows. Its place stays dark, so that no word beside it moves.
 */
export type StarPhase = "comes" | "waits" | "moves" | "rests" | "printed" | "away";

export interface StartStarProps {
  readonly look: StartLook;
  readonly size: StarSize;
  readonly phase: StarPhase;
  /** The words beside it, for a moment of the motion: the light that runs over them needs it. */
  readonly words: (seconds: number) => ReactNode;
  readonly wordRows: number;
  /** Rows of words that come a moment later, below the others: those stay where they are, as long as there is room. */
  readonly laterRows?: number;
  /** Free columns between the star and the words. */
  readonly gap?: number;
  /** Called when the motion is over: by itself, for a key, or because the terminal is too slow. */
  readonly onRest?: () => void;
}

const FRAME_MS = 80;
/** After a pause of the program the motion goes on where it was, and does not jump. */
const LONGEST_STEP_S = 0.1;
/** So many moments in a row the terminal has not taken the last picture: about a second. One late picture is only a busy computer. */
const TOO_SLOW_AFTER = 12;

/** The star of this start. The first screen and the chat are two trees: what one has drawn the other goes on with. */
const shared: {
  key: string;
  star: Star | undefined;
  seconds: number;
  isStill: boolean;
  lastKey: string;
  lastAt: number;
  lastRows: readonly string[] | undefined;
  restKey: string;
  restRows: readonly string[] | undefined;
} = {
  key: "",
  star: undefined,
  seconds: STAR_WAITS_AT,
  isStill: false,
  lastKey: "",
  lastAt: NaN,
  lastRows: undefined,
  restKey: "",
  restRows: undefined,
};

/** What Ink has written of it: the first screen loads the chat only when the star is out. */
const onScreen: { star: "none" | "comes" | "stands" } = { star: "none" };
export const starOnScreen = (): typeof onScreen.star => onScreen.star;

/** The rows of the star itself; below them there are only a few points of the sky. */
const BODY_ROWS: Readonly<Record<StarSize, number>> = { large: 19, small: 12 };
/** The place of the star that is drawn now. */
const drawnAt: { box: DOMElement | null; size: StarSize } = { box: null, size: "small" };
const [DISPLAY_FLEX, DISPLAY_NONE] = [0, 1];

/**
 * A star of which the window shows only a part is not drawn: a list over the message box can take its rows. Its place stays as it is.
 * `roomBelow` says how many rows the window has from the first row of the star on. Asked in every layout, before the picture is painted.
 * True when it is there again and has to be laid out.
 */
export function drawWholeStarOnly(roomBelow: (box: DOMElement) => number): boolean {
  const { box, size } = drawnAt;
  if (box?.yogaNode === undefined) return false;
  const wanted = roomBelow(box) >= BODY_ROWS[size] ? DISPLAY_FLEX : DISPLAY_NONE;
  let isBack = false;
  for (const { yogaNode } of box.childNodes) {
    if (yogaNode === undefined || yogaNode.getDisplay() === wanted) continue;
    yogaNode.setDisplay(wanted);
    isBack ||= wanted === DISPLAY_FLEX;
  }
  return isBack;
}

/** Whether the star of this start rests already, also when it was the first screen that a key was pressed on. */
export const starIsStill = (): boolean => shared.isStill;

/** The next star begins anew, as if none had been drawn in this process: after `/new` and `/clear`. */
export function forgetStar(): void {
  onScreen.star = "none";
  Object.assign(shared, {
    key: "",
    star: undefined,
    seconds: STAR_WAITS_AT,
    isStill: false,
    lastKey: "",
    lastAt: NaN,
    lastRows: undefined,
    restKey: "",
    restRows: undefined,
  });
}

const keyOf = (look: StartLook, size: StarSize): string =>
  [size, ...(look === "drawing" ? [look] : Object.values(look))].join("|");

function rowsAt(look: StartLook, size: StarSize, seconds: number): readonly string[] {
  if (look === "drawing")
    return STAR_DRAWING[size].map((row) => row.padEnd(STAR_CELLS[size].columns));
  const key = keyOf(look, size);
  if (seconds >= STAR_RESTS_AT && shared.restKey === key && shared.restRows !== undefined)
    return shared.restRows;
  if (shared.lastKey === key && shared.lastAt === seconds && shared.lastRows !== undefined)
    return shared.lastRows;
  if (shared.star === undefined || shared.key !== key)
    Object.assign(shared, { key, star: createStar({ ...look, size }) });
  const rows = shared.star!.at(seconds);
  shared.lastKey = key;
  shared.lastAt = seconds;
  shared.lastRows = rows;
  if (seconds >= STAR_RESTS_AT) {
    shared.restKey = key;
    shared.restRows = rows;
  }
  return rows;
}

const StarGrid = memo(function StarGrid({
  rows,
  size,
}: {
  readonly rows: readonly string[];
  readonly size: StarSize;
}) {
  return (
    <>
      {rows.map((row, index) => (
        <Transform
          key={index}
          transform={() => {
            onScreen.star = rows === DARK[size] ? "comes" : "stands";
            return row;
          }}
        >
          <Text wrap="truncate-end">{DARK[size][index]}</Text>
        </Transform>
      ))}
    </>
  );
});

/** What Ink measures. The rows of the star come in where Ink writes a row: only those that have changed cost anything. */
const DARK = Object.fromEntries(
  Object.entries(STAR_CELLS).map(([size, { columns, rows }]) => [
    size,
    Array<string>(rows).fill(" ".repeat(columns)),
  ]),
) as unknown as Readonly<Record<StarSize, readonly string[]>>;

/** The rows of one star at one moment of its motion. */
interface Drawn {
  readonly key: string;
  readonly at: number;
  readonly rows: readonly string[];
}

export function StartStar({
  look,
  size,
  phase,
  words,
  wordRows,
  laterRows = 0,
  gap = STAR_GAP,
  onRest,
}: StartStarProps) {
  const { stdout } = useStdout();
  const cells = STAR_CELLS[size];
  const place = useRef<DOMElement>(null);
  const [isStopped, setStopped] = useState(() => look === "drawing" || shared.isStill);
  const isStill = isStopped || phase === "rests" || phase === "printed";
  const seconds = isStill ? STAR_RESTS_AT : shared.seconds;
  const key = keyOf(look, size);
  // A star that was drawn before is there from the first frame on; a new one comes right after it.
  const [drawn, setDrawn] = useState<Drawn>(() =>
    phase === "printed" || (phase !== "comes" && shared.key === key)
      ? { key, at: seconds, rows: rowsAt(look, size, seconds) }
      : { key, at: -1, rows: DARK[size] },
  );
  // In another size, or on another ground, no frame holds a row of the star before.
  useLayoutEffect(() => {
    Object.assign(drawnAt, { box: place.current, size });
    return () => {
      if (drawnAt.box === place.current) drawnAt.box = null;
    };
  }, [size]);
  const isDark = phase === "comes" || phase === "away";
  const rows =
    phase === "away"
      ? DARK[size]
      : drawn.key === key
        ? drawn.rows
        : isDark
          ? DARK[size]
          : rowsAt(look, size, seconds);
  const shown = useRef(drawn);
  const draw = useCallback(
    (at: number) => {
      const before = shown.current;
      if (before.key === key && before.at === at) return;
      const next = rowsAt(look, size, at);
      if (before.key === key)
        prepareRows(place.current, STAR_CELLS[size].columns, before.rows, next);
      shown.current = { key, at, rows: next };
      setDrawn(shown.current);
    },
    [key],
  );
  useEffect(() => {
    // Kept, so that the words beside it stay as they are while a question needs its rows.
    if (isStill) shared.seconds = STAR_RESTS_AT;
    if (!isDark) draw(shared.seconds);
  }, [draw, isStill, isDark]);

  const rest = useCallback(() => {
    shared.isStill = true;
    setStopped(true);
    onRest?.();
  }, [onRest]);
  // Whoever types wants to work: at the first key everything stands still. So it does when the window changes its size: the terminal folds
  // what stands there, and what is printed once is folded once.
  useInput(rest, { isActive: !isStill && phase !== "away" });
  useEffect(() => {
    if (isStill || stdout === undefined) return;
    stdout.on("resize", rest);
    return () => {
      stdout.off("resize", rest);
    };
  }, [isStill, rest, stdout]);
  useEffect(() => {
    if (phase !== "moves" || isStill) return;
    let before = performance.now();
    let late = 0;
    return subscribeMotion({
      level: "full",
      baseMs: FRAME_MS,
      onTick: () => {
        // The last picture is still on its way: this moment has none, so nothing piles up. A connection that stays behind is too slow.
        if ((stdout?.writableLength ?? 0) > 0) {
          late += 1;
          if (late >= TOO_SLOW_AFTER) rest();
          return;
        }
        late = 0;
        // The window can have another size already, and the program hears of it only after this timer.
        (stdout as { _refreshSize?: () => void } | undefined)?._refreshSize?.();
        if (shared.isStill) return;
        const now = performance.now();
        shared.seconds += Math.min(LONGEST_STEP_S, (now - before) / 1000);
        before = now;
        if (shared.seconds >= STAR_RESTS_AT) rest();
        else draw(shared.seconds);
      },
    });
  }, [phase, isStill, rest, draw, stdout]);

  return (
    <Box flexDirection="row">
      <Box
        ref={place}
        width={cells.columns}
        height={cells.rows}
        flexDirection="column"
        flexShrink={0}
        marginRight={gap}
      >
        {/* A text for each row: of one that the window has cut at its top Ink counts the rows from the first that is seen. */}
        <StarGrid rows={rows} size={size} />
      </Box>
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        marginTop={Math.max(
          0,
          Math.min(Math.floor((cells.rows - wordRows) / 2), cells.rows - wordRows - laterRows),
        )}
      >
        {words(seconds)}
      </Box>
    </Box>
  );
}
