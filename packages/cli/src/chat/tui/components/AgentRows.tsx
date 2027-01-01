/**
 * The rows below the message box as they are drawn: on the page, only the marked one is filled. They always take the same number of rows
 * of the window. The clock is `rows-below.ts`: a new second draws these rows and nothing else.
 */
import { Box, type DOMElement } from "ink";
import { memo, type RefObject, useSyncExternalStore } from "react";
import { laidRow, longestName, rowPieces } from "../agent-rows.js";
import type { MotionLevel } from "../motion.js";
import type { RowsBelow } from "../rows-below.js";
import type { RowLook } from "../team-table.js";
import type { WithTheme } from "../types.js";
import { LaidRows } from "./surface/LaidRows.js";
import { LiveStar } from "./surface/LiveRow.js";
import { usePlace } from "./surface/place.js";
import { SIGN_BEFORE } from "./surface/Row.js";

/** After so long without a word from anybody the star stands still: slow and dead do not look the same. */
const ALIVE_MS = 10_000;

export interface AgentRowsProps extends WithTheme {
  readonly below: RowsBelow;
  readonly height: number;
  readonly columns: number;
  readonly marked: string | undefined;
  /** Omega itself does nothing now, so the star stands here. */
  readonly hasStar: boolean;
  readonly motion: MotionLevel;
  readonly boxRef: RefObject<DOMElement | null>;
}

const BESIDE: RowLook = { kind: "beside" };
const MARKED: RowLook = { kind: "marked" };

export const AgentRows = memo(function AgentRows({
  theme,
  below,
  height,
  columns,
  marked,
  hasStar,
  motion,
  boxRef,
}: AgentRowsProps) {
  const rows = useSyncExternalStore(below.subscribe, below.rows);
  const working = useSyncExternalStore(
    below.subscribe,
    () => below.current().sum.numbers.working > 0,
  );
  const isAlive = useSyncExternalStore(below.subscribe, () => below.isAlive(ALIVE_MS));
  const { left, pad } = usePlace(columns);
  const starAt = left + pad - SIGN_BEFORE;
  // The mark stands where the star would.
  const showsStar = hasStar && working && starAt >= 0 && rows[0]?.id !== marked;
  return (
    <Box ref={boxRef} flexDirection="column" flexShrink={0} height={height} overflow="hidden">
      {showsStar ? (
        <Box position="absolute" marginLeft={starAt} width={1}>
          <LiveStar theme={theme} motion={isAlive ? motion : "off"} cells={1} />
        </Box>
      ) : null}
      <LaidRows
        theme={theme}
        columns={columns}
        rows={rows.map((row) => laidRow(rowPieces(row, columns, longestName(rows))))}
        looks={rows.map(({ id }) => (id === marked ? MARKED : BESIDE))}
      />
    </Box>
  );
});
