import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";

export interface WorkingIndicatorProps extends WithTheme {
  /** The current status label (e.g. "thinking", "running tools"). */
  readonly label?: string;
  /** Spinner frame set (ST7); defaults to braille. */
  readonly frames?: readonly string[];
  /** W2-12 — motion level; `off` freezes the spinner + clock, `reduced` slows both. Default: full. */
  readonly motion?: MotionLevel;
}

/**
 * The "working" line shown while a turn is in flight but nothing has streamed yet — an animated
 * braille spinner, the live status label, and an elapsed-seconds counter with the interrupt hint.
 * Frame 0 + 0s on the first synchronous render keeps it deterministic for tests. Both the spinner and
 * the elapsed clock route through motion.ts (W2-12): under `off` the spinner is still, and the elapsed
 * clock — information, not decoration — keeps counting at a calm cadence (an `essential` clock), so a
 * long turn never reads "0s" as if hung. The elapsed reads REAL wall-clock time at every tick.
 */
export function WorkingIndicator({ theme, label = "working", frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL }: WorkingIndicatorProps) {
  const [frame, setFrame] = useState(0);
  const mountAtRef = useRef<number>(Date.now());
  const [now, setNow] = useState(mountAtRef.current);
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 80, onTick: () => setFrame((f) => (f + 1) % cels.length) }),
    [motion, cels.length],
  );
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, essential: true, onTick: () => setNow(Date.now()) }),
    [motion],
  );
  const elapsed = Math.floor((now - mountAtRef.current) / 1000);
  return (
    <Box marginTop={1}>
      <Text color={theme.accent}>{cels[frame % cels.length] ?? ""}</Text>
      <Text color={theme.muted}>{` ${label}`}</Text>
      <Text color={theme.dim} dimColor>{` ${elapsed}s · esc to interrupt`}</Text>
    </Box>
  );
}
