import { useEffect, useRef } from "react";
import { noteTerminalReply, useStdin, useStdout } from "ink";
import { keyRuns } from "./held-key.js";
import { createTerminalInputGuard, installTerminalInputGuard, type GuardableEmitter, type TerminalInputGuard } from "./terminal-input-guard.js";
import { joinSplitAnswers } from "./split-answer.js";
import { writeTtyControlSequence } from "./terminal-input.js";
import { ATTRIBUTES_QUERY, shouldAskTerminalAttributes } from "./terminal-rewrap.js";

export interface TerminalInputGuardHookOptions {
  /** False takes the guard away, for a screen that hands its keys to the next one. */
  readonly isActive?: boolean;
  /** False leaves the question to the next screen: a late answer to two questions could be cut between two guards. */
  readonly asksTerminal?: boolean;
  /** A second Ctrl-C inside this window exits, whatever overlay or turn is active. */
  readonly exitWindowMs: number;
  /** See {@link TerminalInputGuardOptions.firstCtrlCAt}; read when the guard is installed. */
  readonly firstCtrlCAt?: number;
  /** The exit itself (the App passes `controller.stop`). */
  readonly onExit: () => void;
  /** A first Ctrl-C was seen (it still reaches the active handlers). */
  readonly onArmed?: () => void;
  /** A key handler threw; the key was dropped for that handler and the session kept running. */
  readonly onListenerError?: (error: unknown) => void;
  /** An SGR mouse report; return true to consume it (see TerminalInputGuardOptions.onMouse). */
  readonly onMouse?: (event: string) => boolean;
  /** Would Alt+`ch` act right now? False splits a merged ESC + `ch` into Esc then `ch` (rule 6). */
  readonly metaChordIsLive?: (ch: string) => boolean;
  /** See {@link TerminalInputGuardOptions.takesText}. */
  readonly takesText?: () => boolean;
}

/** What the App can ask of the installed guard. */
export interface TerminalInputGuardHandle {
  /** See {@link TerminalInputGuard.disarm}: the Ctrl-C just seen did something else, so it arms nothing. */
  readonly disarmCtrlCExit: () => void;
}

/**
 * Mount the {@link createTerminalInputGuard} in front of Ink's stdin emitter for the life of the app.
 * The callbacks are read through a ref, so the guard is installed once and always calls the
 * latest closures (the exit and hint paths close over App state that changes every render).
 *
 * When the environment does not say what the terminal does to its lines on a resize, the terminal is asked what it is
 * as soon as the guard can catch the answer.
 */
export function useTerminalInputGuard(options: TerminalInputGuardHookOptions): TerminalInputGuardHandle {
  const { internal_eventEmitter: emitter, stdin } = useStdin();
  const { stdout } = useStdout();
  const isActive = options.isActive !== false;
  const latest = useRef(options);
  latest.current = options;
  const installed = useRef<TerminalInputGuard | undefined>(undefined);
  const handle = useRef<TerminalInputGuardHandle>({ disarmCtrlCExit: () => installed.current?.disarm() });
  useEffect(() => {
    if (emitter === undefined || !isActive) {
      return;
    }
    keyRuns(emitter); // from the start, so that a key held down since before a card opened is known there
    const guard = createTerminalInputGuard({
      exitWindowMs: latest.current.exitWindowMs,
      ...(latest.current.firstCtrlCAt !== undefined ? { firstCtrlCAt: latest.current.firstCtrlCAt } : {}),
      onExit: () => latest.current.onExit(),
      onArmed: () => latest.current.onArmed?.(),
      onMouse: (event) => latest.current.onMouse?.(event) === true,
      metaChordIsLive: (ch) => latest.current.metaChordIsLive?.(ch) ?? true,
      onAttributes: noteTerminalReply,
      takesText: () => latest.current.takesText?.() === true,
    });
    installed.current = guard;
    const uninstall = installTerminalInputGuard(emitter as unknown as GuardableEmitter, guard, (error) => {
      try {
        latest.current.onListenerError?.(error);
      } catch {
        // The reporter must never become the next failure on the input path.
      }
    });
    const ask = latest.current.asksTerminal !== false && shouldAskTerminalAttributes(process.env, stdin.isTTY === true && stdout.isTTY === true);
    const stopJoining = joinSplitAnswers(emitter as unknown as GuardableEmitter, ask);
    if (ask) {
      writeTtyControlSequence(stdout, ATTRIBUTES_QUERY);
    }
    return () => {
      noteTerminalReply(undefined);
      if (installed.current === guard) { installed.current = undefined; }
      stopJoining();
      uninstall();
    };
  }, [emitter, isActive, stdin, stdout]);
  return handle.current;
}
