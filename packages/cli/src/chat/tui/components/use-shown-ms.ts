import { useStdin, useStdout } from "ink";
import { useEffect, useLayoutEffect, useRef } from "react";
import { subscribeMotion } from "../motion.js";
import { keyRuns, type KeyRun, type KeyRuns } from "../held-key.js";
import { CONSENT_SHORTCUT_ARM_MS, TYPING_STOPS_MS, WRITING_OVER_MS } from "../consent-gesture.js";
import { createReadingClock, type ReadingClock } from "../reading-clock.js";
import { msSince } from "../typing-pause.js";
import { answeredWithKey, mayStillBeHeld, questionOnScreen, questionTookKey, typedElsewhereAt } from "../terminal-input-guard.js";

/**
 * Writes the frame at once when `says` changes, instead of at its turn on a slow screen. `says` names what the next
 * key does (the highlight, the typed text, a notice), so that what is on screen and what Enter does agree.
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

/** What a question knows about its own time and about the keys that came before it. */
export interface PromptClock {
  /**
   * How long the question has stood on the terminal. Not finite until it is drawn and the keys that waited before that
   * are read. A program that stood still did not stop this time: the person saw the question all the while.
   */
  shownMs(): number;
  /** The same without the time in which the program read no keys. */
  readMs(): number;
  /** How long it has stood without another window size, another layout or a stop of the process in between. */
  unchangedMs(): number;
  /** The key being handled may be one that was already held down when the question came. */
  keyHeld(): boolean;
  /** Start the time again: the keys right behind this moment were not aimed at the question. */
  restart(): void;
  /** Whether text that was begun before the question is still being typed ({@link TYPING_STOPS_MS}). */
  typing(): boolean;
  /** Whether the last text of a message, also from before the question, is less than {@link WRITING_OVER_MS} ago. */
  writing(): boolean;
  /** More of that text came. */
  typedOn(): void;
  /** Text came that stands on the question and can be a part of that message: {@link writing} starts anew, not `typing`. */
  wroteOn(): void;
  /** Reading time since the same key was pressed before, with no other key in between. */
  sinceSameKey(): number | undefined;
  /** Reading time since Enter was pressed, as {@link sinceSameKey} will count it at the next one. Undefined when another key came last, or none. */
  sinceEnter(): number | undefined;
  /** The key being handled was for this question. */
  tookKey(): void;
  /** That key answered it: its repeats are not text for what comes after. */
  answered(): void;
}

/** The most reading time that is counted. */
const COUNTED_MS = 1_500;

/**
 * The time a question has stood. It starts when the frame that holds it has been written and the input that was
 * waiting has been read, never when it mounts. `prompt` names what is asked; undefined while nothing is. Another
 * question starts it again; another window size or a stop of the process does not, because the person has seen it.
 * `layout` names where its parts stand, for a question whose parts can move. `rests`: nothing of it is written while nobody does anything;
 * it is written again with each key instead of each second.
 */
export function usePromptClock(
  prompt: string | undefined,
  now: () => number = Date.now,
  layout?: string,
  rests = false,
): PromptClock {
  const { stdout, paintPending, repaint } = useStdout();
  const { internal_eventEmitter: emitter } = useStdin();
  const latest = useRef({ now });
  latest.current = { now };
  const state = useRef<
    | {
        drawnAt: number | undefined;
        changedAt: number;
        /** Reading time since the last text for something else, or since the question was drawn. */
        pause: ReadingClock;
        /** How long that text had stopped before the question was drawn; only while it was still on its way. */
        stopped: number | undefined;
        /** The same however long it had stopped, and the time since then or since the last text on the question. */
        sinceText: number;
        wrote: ReadingClock;
        reading: ReadingClock;
        runs: KeyRuns | undefined;
        early: KeyRun | undefined;
      }
    | undefined
  >(undefined);
  state.current ??= {
    drawnAt: undefined,
    changedAt: Number.NEGATIVE_INFINITY,
    pause: createReadingClock(TYPING_STOPS_MS, () => latest.current.now()),
    stopped: undefined,
    sinceText: Number.POSITIVE_INFINITY,
    wrote: createReadingClock(WRITING_OVER_MS, () => latest.current.now()),
    reading: createReadingClock(COUNTED_MS, () => latest.current.now()),
    runs: undefined,
    early: undefined,
  };
  const at = state.current;
  const handle = useRef<PromptClock | undefined>(undefined);
  handle.current ??= {
    shownMs: () => {
      if (at.drawnAt === undefined) return Number.NEGATIVE_INFINITY;
      // While text for something else was on its way, keys that waited may still belong to it.
      return at.stopped !== undefined ? at.reading.elapsed() : msSince(at.drawnAt, latest.current.now());
    },
    readMs: () => (at.drawnAt === undefined ? Number.NEGATIVE_INFINITY : at.reading.elapsed()),
    unchangedMs: () => Math.min(handle.current!.shownMs(), msSince(at.changedAt, latest.current.now())),
    keyHeld: () => {
      const run = at.runs?.current();
      return mayStillBeHeld() || (run !== undefined && (run.repeat || run === at.early));
    },
    restart: () => {
      at.drawnAt = latest.current.now();
      at.reading.restart();
      at.early = at.runs?.current();
    },
    typing: () => at.stopped !== undefined && at.stopped + at.pause.elapsed() < TYPING_STOPS_MS,
    writing: () => at.sinceText + at.wrote.elapsed() < WRITING_OVER_MS,
    typedOn: () => {
      at.stopped = 0;
      at.pause.restart();
      handle.current!.wroteOn();
    },
    wroteOn: () => {
      at.sinceText = 0;
      at.wrote.restart();
    },
    sinceSameKey: () => at.runs?.sinceSame,
    sinceEnter: () => (at.runs?.lastKey === "enter" ? at.runs.sincePressed("enter") : undefined),
    tookKey: () => {
      paintPending(true); // what it decides on is on the terminal, also right after a resize
      questionTookKey();
    },
    answered: () => {
      const key = at.runs?.lastKey;
      if (key !== undefined) answeredWithKey(key);
    },
  };
  const clock = handle.current;
  useLayoutEffect(() => {
    if (layout !== undefined) at.changedAt = latest.current.now();
  }, [at, layout]);
  // Ahead of the question's own key handler, wherever it calls this hook. Node may hand over a key before the signal
  // for a resize that came first: ask the terminal, so that a window that became too small is known.
  useLayoutEffect(() => {
    if (emitter === undefined) return undefined;
    const runs = keyRuns(emitter);
    at.runs = runs;
    return runs.onKey(() => {
      if (at.drawnAt === undefined && prompt === undefined) return;
      (stdout as { _refreshSize?: () => void } | undefined)?._refreshSize?.();
      if (clock.shownMs() < CONSENT_SHORTCUT_ARM_MS) at.early = runs.current();
      if (rests) repaint();
    });
  }, [at, clock, emitter, stdout, prompt, rests, repaint]);
  useLayoutEffect(() => {
    at.drawnAt = undefined;
    if (prompt === undefined) return undefined;
    paintPending();
    let turn = setImmediate(() => {
      turn = setImmediate(() => {
        at.sinceText = msSince(typedElsewhereAt(), latest.current.now());
        at.stopped = at.sinceText < TYPING_STOPS_MS ? at.sinceText : undefined;
        at.pause.restart();
        at.wrote.restart();
        clock.restart();
      });
    });
    const off = questionOnScreen();
    return () => {
      clearImmediate(turn);
      off();
    };
  }, [prompt]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    at.reading.stop();
    at.pause.stop();
    at.wrote.stop();
  }, [at]);
  // Something else may draw over what the person is deciding on: write all of it again every second, or with each key where it `rests`,
  // and at once when the window changes or the process goes on after a stop.
  const asking = prompt !== undefined;
  useEffect(
    () => (asking && !rests ? subscribeMotion({ level: "full", baseMs: 1_000, onTick: repaint }) : undefined),
    [repaint, asking, rests],
  );
  useEffect(() => {
    if (!asking) return undefined;
    const changed = (): void => {
      at.changedAt = latest.current.now();
      repaint();
    };
    stdout?.on("resize", changed);
    process.on("SIGCONT", changed);
    return () => {
      stdout?.off("resize", changed);
      process.off("SIGCONT", changed);
    };
  }, [at, stdout, repaint, asking]);
  return clock;
}
