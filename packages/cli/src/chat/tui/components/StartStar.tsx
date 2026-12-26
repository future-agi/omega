import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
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
 */
export type StarPhase = "comes" | "waits" | "moves" | "rests" | "printed";

export interface StartStarProps {
  readonly look: StartLook;
  readonly size: StarSize;
  readonly phase: StarPhase;
  /** The words beside it, for a moment of the motion: the light that runs over them needs it. */
  readonly words: (seconds: number) => ReactNode;
  readonly wordRows: number;
  /** Rows of words that come a moment later, below the others: those stay where they are, as long as there is room. */
  readonly laterRows?: number;
  /** Called when the motion is over: by itself, for a key, or because the terminal is too slow. */
  readonly onRest?: () => void;
}

const FRAME_MS = 80;
/** After a pause of the program the motion goes on where it was, and does not jump. */
const LONGEST_STEP_S = 0.1;

/** The star of this start. The first screen and the chat are two trees: what one has drawn the other goes on with. */
const shared: { key: string; star: Star | undefined; seconds: number; isStill: boolean } = {
  key: "",
  star: undefined,
  seconds: STAR_WAITS_AT,
  isStill: false,
};

/** What Ink has written of it: the first screen loads the chat only when the star is out. */
const onScreen: { star: "none" | "comes" | "stands" } = { star: "none" };
export const starOnScreen = (): typeof onScreen.star => onScreen.star;

/** Whether the star of this start rests already, also when it was the first screen that a key was pressed on. */
export const starIsStill = (): boolean => shared.isStill;

/** For tests: as if no star had been drawn in this process. */
export function forgetStar(): void {
  onScreen.star = "none";
  Object.assign(shared, { key: "", star: undefined, seconds: STAR_WAITS_AT, isStill: false });
}

const keyOf = (look: StartLook, size: StarSize): string =>
  [size, ...(look === "drawing" ? [look] : Object.values(look))].join("|");

function rowsAt(look: StartLook, size: StarSize, seconds: number): readonly string[] {
  if (look === "drawing")
    return STAR_DRAWING[size].map((row) => row.padEnd(STAR_CELLS[size].columns));
  const key = keyOf(look, size);
  if (shared.star === undefined || shared.key !== key)
    Object.assign(shared, { key, star: createStar({ ...look, size }) });
  return shared.star!.at(seconds);
}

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
  const rows =
    drawn.key === key ? drawn.rows : phase === "comes" ? DARK[size] : rowsAt(look, size, seconds);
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
    if (phase !== "comes") draw(isStill ? STAR_RESTS_AT : shared.seconds);
  }, [draw, isStill, phase]);

  const rest = useCallback(() => {
    shared.isStill = true;
    setStopped(true);
    onRest?.();
  }, [onRest]);
  // Whoever types wants to work: at the first key everything stands still. So it does when the window changes its size: the terminal folds
  // what stands there, and what is printed once is folded once.
  useInput(rest, { isActive: !isStill });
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
    return subscribeMotion({
      level: "full",
      baseMs: FRAME_MS,
      onTick: () => {
        // The last picture is still on its way: this connection is too slow for one that moves.
        if ((stdout?.writableLength ?? 0) > 0) return rest();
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
        flexShrink={0}
        marginRight={STAR_GAP}
      >
        <Transform
          transform={(_, index) => {
            onScreen.star = rows === DARK[size] ? "comes" : "stands";
            return rows[index] ?? "";
          }}
        >
          <Text wrap="truncate-end">{DARK[size].join("\n")}</Text>
        </Transform>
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
