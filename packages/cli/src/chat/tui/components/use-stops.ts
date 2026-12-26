import { useEffect, useRef } from "react";
import { msSince } from "../typing-pause.js";

/** A timer looks this often whether the process stood still. */
const LOOK_MS = 250;
/** It did when the timer comes this much late: a stop, but also a busy machine or a laptop that slept. */
const LATE_MS = 500;
/** The signal of a stop comes within this time behind the keys, if there was one. */
const JUST_NOW_MS = 300;

export interface Stops {
  /** How long ago the process went on after a stop (ms), by the signal that says so. */
  sinceStopMs(): number;
  /** The process stood still just now. A stop may be why, and its signal can come behind the keys typed meanwhile. */
  mayHaveStopped(): boolean;
}

/** For a question that no key may answer which was typed while the process was stopped. */
export function useStops(): Stops {
  const kept = useRef<Stops & { readonly watch: () => () => void }>(undefined);
  kept.current ??= stops();
  const { watch } = kept.current;
  useEffect(watch, [watch]);
  return kept.current;
}

function stops(): Stops & { readonly watch: () => () => void } {
  let endedAt = Number.NEGATIVE_INFINITY;
  // By a clock that nobody sets: another time of day is no standstill.
  let lookedAt = performance.now();
  let stoodStillAt = Number.NEGATIVE_INFINITY;
  const look = (): void => {
    const now = performance.now();
    if (now - lookedAt > LOOK_MS + LATE_MS) stoodStillAt = now;
    lookedAt = now;
  };
  const ended = (): void => {
    endedAt = Date.now();
  };
  return {
    sinceStopMs: () => msSince(endedAt),
    mayHaveStopped: () => {
      look();
      return performance.now() - stoodStillAt < JUST_NOW_MS;
    },
    watch: () => {
      lookedAt = performance.now();
      const timer = setInterval(look, LOOK_MS);
      timer.unref?.();
      process.on("SIGCONT", ended);
      return () => {
        clearInterval(timer);
        process.off("SIGCONT", ended);
      };
    },
  };
}
