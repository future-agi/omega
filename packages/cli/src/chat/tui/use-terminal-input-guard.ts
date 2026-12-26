import { useEffect, useRef } from "react";
import { useStdin } from "ink";
import { askedBackground } from "./background-question.js";
import { keyRuns } from "./held-key.js";
import { createTerminalInputGuard, installTerminalInputGuard, type GuardableEmitter, type TerminalInputGuard, type TerminalInputGuardOptions } from "./terminal-input-guard.js";
import { createPasteHold, type PasteHold } from "./terminal-input.js";

/** The paste that is on its way in each terminal. The chat takes over from the first screen in the middle of one. */
const pastes = new WeakMap<object, PasteHold>();

export interface TerminalInputGuardHookOptions {
  /** False takes the guard away, for a screen that hands its keys to the next one. */
  readonly isActive?: boolean;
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
  /** See {@link TerminalInputGuardOptions.onCopy}. */
  readonly onCopy?: () => boolean;
  /** See {@link TerminalInputGuardOptions.onKey}. */
  readonly onKey?: () => void;
  /** See {@link TerminalInputGuardOptions.find}; read when the guard is installed. */
  readonly find?: NonNullable<TerminalInputGuardOptions["find"]>;
  /** Would Alt+`ch` act right now? False splits a merged ESC + `ch` into Esc then `ch` (rule 6). */
  readonly metaChordIsLive?: (ch: string) => boolean;
  /** See {@link TerminalInputGuardOptions.takesText}. */
  readonly takesText?: () => boolean;
  /** An Enter right behind the answer to a question was not used: it did not send what stands in the message box. */
  readonly onEnterDropped?: () => void;
  /** A paste has been on its way for a moment and its end has not come yet; false when it is there. */
  readonly onSlowPaste?: (isSlow: boolean) => void;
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
 */
export function useTerminalInputGuard(options: TerminalInputGuardHookOptions): TerminalInputGuardHandle {
  const { internal_eventEmitter: emitter } = useStdin();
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
    const replies = askedBackground()?.replies; // it goes on from screen to screen: an answer can come while they change
    const paste = pastes.get(emitter) ?? createPasteHold();
    pastes.set(emitter, paste);
    const guard = createTerminalInputGuard({
      ...(replies !== undefined ? { replies } : {}),
      paste,
      exitWindowMs: latest.current.exitWindowMs,
      ...(latest.current.firstCtrlCAt !== undefined ? { firstCtrlCAt: latest.current.firstCtrlCAt } : {}),
      onExit: () => latest.current.onExit(),
      onArmed: () => latest.current.onArmed?.(),
      onMouse: (event) => latest.current.onMouse?.(event) === true,
      onCopy: () => latest.current.onCopy?.() === true,
      onKey: () => latest.current.onKey?.(),
      metaChordIsLive: (ch) => latest.current.metaChordIsLive?.(ch) ?? true,
      takesText: () => latest.current.takesText?.() === true,
      ...(latest.current.find !== undefined ? { find: latest.current.find } : {}),
    });
    installed.current = guard;
    const uninstall = installTerminalInputGuard(emitter as unknown as GuardableEmitter, guard, (error) => {
      try {
        latest.current.onListenerError?.(error);
      } catch {
        // The reporter must never become the next failure on the input path.
      }
    }, () => latest.current.onEnterDropped?.(), (isSlow) => latest.current.onSlowPaste?.(isSlow));
    return () => {
      if (installed.current === guard) { installed.current = undefined; }
      uninstall();
    };
  }, [emitter, isActive]);
  return handle.current;
}
