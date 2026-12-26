import { useStdin, useStdout } from "ink";
import { useEffect, useLayoutEffect, useRef } from "react";
import { subscribeMotion } from "../motion.js";
import { keyRuns, type KeyRun, type KeyRuns } from "../held-key.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { afterWaitingKeys, createReadingClock, type ReadingClock } from "../reading-clock.js";
import { APPROVAL_ARRIVAL_BARRIER_MS } from "./approval-keys.js";

/**
 * Writes the frame at once when `says` changes, instead of at its turn on a slow screen. `says` names what the next
 * key does (the highlight, a pause after typing, a notice), so that what is on screen and what Enter does agree.
 *
 * Returns what was on the screen when the key being handled was read. Keys of one read are handled together, so a
 * frame counts only from the next turn of the event loop.
 */
export function usePaintAtOnce(says: string): () => string | undefined {
  const { paintPending } = useStdout();
  const drawn = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    paintPending();
    const nextTurn = setImmediate(() => {
      drawn.current = says;
    });
    return () => clearImmediate(nextTurn);
  }, [paintPending, says]);
  return () => drawn.current;
}

/** What a prompt knows about the key it is handling (consent rules 9 and 10). */
export interface PromptClock {
  /** How long the prompt has been on the terminal while keys were read. Not finite until it is drawn. Counts to {@link APPROVAL_ARRIVAL_BARRIER_MS}. */
  shownMs(): number;
  /** The key being handled may be one that was already held down when the prompt could not be answered yet. */
  keyHeld(): boolean;
  /** The key being handled was pressed before the prompt was drawn: it waited in the terminal meanwhile. */
  undrawn(): boolean;
  /** Start the wait again: the keys right behind this moment were not aimed at the prompt. */
  restart(): void;
  /**
   * The key being handled chose `what`. That counts only if the wait was over when the key went down. `named`: the
   * prompt now says what the next Enter answers, so it counts for a key that was held down as well.
   */
  choose(what: string, named?: boolean): void;
  /** `what` was chosen since the wait ended. Another question, a resize or a stop of the process forgets it. */
  chose(what: string): boolean;
}

/**
 * Consent rule 9's clock: how long the terminal has SHOWN this prompt at its present size. It starts when the
 * frame that holds the prompt has been written, never when the prompt mounts: frames are paced by their cost,
 * so on a slow screen a prompt could otherwise be answered before it was drawn. A waiting frame is painted at
 * once here, and painted again every second. Another prompt in its place, a resize, or a stop of the process
 * (the terminal showed the shell) starts the clock again; until that frame is out, the time shown is not a
 * finite number, which never arms a prompt. It counts only the time in which the app was reading keys
 * (`reading-clock.ts`): keys pressed while it was busy arrive afterwards, all at once.
 *
 * `prompt` names what is asked; undefined while nothing is.
 */
export function usePromptClock(
  prompt: string | undefined,
  now: () => number = Date.now,
): PromptClock {
  const { stdout, paintPending, repaint } = useStdout();
  const { internal_eventEmitter: emitter } = useStdin();
  const latest = useRef({ prompt, now });
  latest.current = { prompt, now };
  const state = useRef<
    | {
        clock: ReadingClock;
        drawn: string | undefined;
        undrawn: boolean;
        runs: KeyRuns | undefined;
        early: KeyRun | undefined;
        choice: string | undefined;
      }
    | undefined
  >(undefined);
  state.current ??= {
    clock: createReadingClock(APPROVAL_ARRIVAL_BARRIER_MS, () => latest.current.now()),
    drawn: undefined,
    undrawn: true,
    runs: undefined,
    early: undefined,
    choice: undefined,
  };
  const at = state.current;
  const keyNow = (): string | undefined =>
    latest.current.prompt === undefined
      ? undefined
      : `${latest.current.prompt} ${stdout?.columns}x${stdout?.rows}`;
  const key = keyNow();
  const handle = useRef<PromptClock | undefined>(undefined);
  handle.current ??= {
    shownMs: () => {
      const wanted = keyNow();
      return wanted !== undefined && wanted === at.drawn
        ? at.clock.elapsed()
        : Number.NEGATIVE_INFINITY;
    },
    keyHeld: () => {
      const run = at.runs?.current();
      return run !== undefined && (run.repeat || run === at.early);
    },
    undrawn: () => at.undrawn,
    restart: () => {
      at.clock.restart();
      at.early = at.runs?.current();
    },
    choose: (what, named = false) => {
      const begunEarly = at.early !== undefined && at.runs?.current() === at.early;
      const counts = clock.shownMs() >= CONSENT_SHORTCUT_ARM_MS && (named || !begunEarly);
      at.choice = counts ? what : undefined;
    },
    chose: (what) => at.choice === what,
  };
  const clock = handle.current;
  // Ahead of the prompt's own key handler, wherever the prompt calls this hook. Node may hand over a key before the
  // signal for a resize that came first: ask the terminal, and a changed size arrives as the event below. A key that
  // comes too early is remembered, so that the same key still held down later does not count either.
  useLayoutEffect(() => {
    if (emitter === undefined) return undefined;
    const runs = keyRuns(emitter);
    at.runs = runs;
    return runs.onKey(() => {
      if (latest.current.prompt === undefined) return;
      (stdout as { _refreshSize?: () => void } | undefined)?._refreshSize?.();
      if (clock.shownMs() < CONSENT_SHORTCUT_ARM_MS) at.early = runs.current();
    });
  }, [at, clock, emitter, stdout]);
  useLayoutEffect(() => {
    at.drawn = undefined;
    at.undrawn = true;
    at.choice = undefined;
    at.clock.stop();
    if (key === undefined) return undefined;
    paintPending();
    at.drawn = key;
    clock.restart();
    return afterWaitingKeys(() => {
      at.undrawn = false;
    });
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => at.clock.stop(), [at]);
  // Something else may draw over what the person is deciding on: write all of it again every second.
  const asking = key !== undefined;
  useEffect(
    () => (asking ? subscribeMotion({ level: "full", baseMs: 1_000, onTick: repaint }) : undefined),
    [repaint, asking],
  );
  // A key can arrive after a resize and before the prompt is drawn at the new size: the clock starts again on the
  // event itself, not at the next render.
  useEffect(() => {
    if (!asking) return undefined;
    const restart = (): void => {
      at.choice = undefined;
      clock.restart();
      repaint(); // a terminal that goes back to its old size may have moved the rows
    };
    stdout?.on("resize", restart);
    process.on("SIGCONT", restart);
    return () => {
      stdout?.off("resize", restart);
      process.off("SIGCONT", restart);
    };
  }, [at, stdout, repaint, clock, asking]);
  return clock;
}
