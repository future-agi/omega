import { memo, useEffect, useSyncExternalStore } from "react";
import { Box, Text } from "ink";
import type { MotionLevel } from "../motion.js";
import type { WithTheme } from "../types.js";
import type { RunTally } from "../run-status.js";

export interface RunStatusProps extends WithTheme {
  readonly tally: RunTally;
  readonly columns: number;
  readonly rows: number;
  /** `/access on`: the rows change every ten seconds. */
  readonly calm: boolean;
  readonly motion: MotionLevel;
  /** Ctrl+O opens all steps; false when `/keymap` put another action on it. */
  readonly stepsKey: boolean;
  /** Esc closes something else first. */
  readonly escIsTaken: boolean;
}

/**
 * The rows above the input while the agent works, rewritten in place (run-block.ts finds the words):
 *
 *   ● Fixing the sign-in check · 24m 05s · Esc stops
 *     ✓ Changed login.ts and session.ts
 *     › Running npm test · 12s
 *
 * Every row is one row: the words are fitted to the window before they come here.
 */
export const RunStatus = memo(function RunStatus({
  theme,
  tally,
  columns,
  rows,
  calm,
  motion,
  stepsKey,
  escIsTaken,
}: RunStatusProps) {
  const view = useSyncExternalStore(tally.subscribe, tally.getSnapshot);
  useEffect(
    () => tally.fitTo({ columns, rows, calm, motion, key: stepsKey, escIsTaken }),
    [tally, columns, rows, calm, motion, stepsKey, escIsTaken],
  );
  if (view.rows.length === 0) return null;
  return (
    <Box marginTop={1} flexDirection="column">
      {view.rows.map((row, index) => (
        <Text
          key={index}
          wrap="truncate-end"
          color={
            row.warn
              ? theme.warn
              : row.first
                ? theme.text
                : row.quoted === true
                  ? theme.dim
                  : theme.muted
          }
        >
          {row.first ? null : "  "}
          {row.mark === "" ? null : (
            <Text
              color={
                row.warn
                  ? theme.warn
                  : row.first
                    ? theme.accent
                    : row.mark === "✗"
                      ? theme.danger
                      : theme.muted
              }
            >
              {`${row.mark} `}
            </Text>
          )}
          {row.text}
        </Text>
      ))}
    </Box>
  );
});
