// Two small hooks of the task tree screen: one concern, time. `useReplay` plays a run's recorded tree events
// back, one position at a time from the first, then returns to the latest; `useStarts` counts how many times the
// shown run started executing, so its tree events are read again after a Continue.

import { useCallback, useEffect, useRef, useState } from "react";

/** How long Replay shows each event. */
export const REPLAY_STEP_MS = 120;

export interface Replay {
  /** The position being shown, or undefined when not replaying. */
  readonly at: number | undefined;
  start(): void;
  stop(): void;
}

export function useReplay(count: number): Replay {
  const [at, setAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (at === undefined) return;
    const timer = setTimeout(() => setAt(at >= count ? undefined : at + 1), REPLAY_STEP_MS);
    return () => clearTimeout(timer);
  }, [at, count]);
  const start = useCallback(() => setAt(count > 0 ? 1 : undefined), [count]);
  const stop = useCallback(() => setAt(undefined), []);
  return { at, start, stop };
}

export function useStarts(runId: string | undefined, executing: boolean): number {
  const [starts, setStarts] = useState(0);
  const seen = useRef<{ runId: string | undefined; executing: boolean }>({ runId, executing });
  useEffect(() => {
    const before = seen.current;
    seen.current = { runId, executing };
    if (before.runId === runId && !before.executing && executing) setStarts((count) => count + 1);
  }, [runId, executing]);
  return starts;
}
