import { useEffect, useRef } from "react";
import { useStdin, useStdout } from "ink";
import { noteTerminalFocus } from "./terminal-focus.js";
import { askedBackground } from "./background-question.js";
import { keyRuns } from "./held-key.js";
import { createKeyPainter } from "./key-painter.js";
import { noteTypingActivity } from "./stream-event-batcher.js";
import { createTerminalInputGuard, installTerminalInputGuard, type GuardableEmitter, type TerminalInputGuard, type TerminalInputGuardOptions } from "./terminal-input-guard.js";
import { createPasteHold, type PasteHold } from "./terminal-input.js";
import type { ChatForWheel } from "./wheel-by-keys.js";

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
  /**
   * An SGR mouse report; return `true` to consume and trigger a prompt repaint, `"quiet"` to consume
   * without triggering a repaint (e.g. `?1003h` hover motion over the same target), or `false` to pass through.
   */
  readonly onMouse?: (event: string) => boolean | "quiet";
  /** The chat that a wheel scrolls also where it arrives as arrow keys (wheel-by-keys.ts). */
  readonly chatForWheel?: ChatForWheel;
  /** See {@link TerminalInputGuardOptions.onCopy}. */
  readonly onCopy?: () => boolean;
  /** See {@link TerminalInputGuardOptions.onKey}. */
  readonly onKey?: () => void;
  /** See {@link TerminalInputGuardOptions.takesKey}. */
  readonly takesKey?: (key: string) => boolean;
  /** See {@link TerminalInputGuardOptions.onEsc}. */
  readonly onEsc?: () => boolean;
  /** See {@link TerminalInputGuardOptions.onOwnMessage}. */
  readonly onOwnMessage?: (direction: "up" | "down") => boolean;
  /** See {@link TerminalInputGuardOptions.find}; read when the guard is installed. */
  readonly find?: NonNullable<TerminalInputGuardOptions["find"]>;
  /** Would Alt+`ch` act right now? False splits a merged ESC + `ch` into Esc then `ch` (rule 6). */
  readonly metaChordIsLive?: (ch: string) => boolean;
  /** See {@link TerminalInputGuardOptions.isAsked}. */
  readonly isAsked?: () => boolean;
  /** See {@link TerminalInputGuardOptions.isBoxMenu}. */
  readonly isBoxMenu?: () => boolean;
  /** See {@link TerminalInputGuardOptions.takesText}. */
  readonly takesText?: () => boolean;
  /** An Enter right behind the answer to a question was not used: it did not send what stands in the message box. */
  readonly onEnterDropped?: () => void;
  /** A paste has been on its way for a moment and its end has not come yet; false when it is there. */
  readonly onSlowPaste?: (isSlow: boolean) => void;
  /** Fired when DECSET 1004 focus-in (`\x1b[I`) arrives. */
  readonly onFocusIn?: () => void;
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
  const { paintPending } = useStdout();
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
    const painter = createKeyPainter(() => void paintPending("soon"));
    const guard = createTerminalInputGuard({
      ...(replies !== undefined ? { replies } : {}),
      paste,
      exitWindowMs: latest.current.exitWindowMs,
      ...(latest.current.firstCtrlCAt !== undefined ? { firstCtrlCAt: latest.current.firstCtrlCAt } : {}),
      onExit: () => latest.current.onExit(),
      onArmed: () => latest.current.onArmed?.(),
      onMouse: (event) => {
        const result = latest.current.onMouse?.(event) ?? false;
        const isTaken = result === true || result === "quiet";
        // A wheel turned fast sends a hundred reports a second, and a frame of the full screen has many new rows. A line to
        // another computer may not carry that: there the wheel keeps the pace of the other frames.
        // Non-transition `?1003h` motion returns `"quiet"` so it NEVER floods the key painter or Ink backoff!
        if (result === true && process.env.SSH_CONNECTION === undefined && process.env.SSH_TTY === undefined) painter.keyCame();
        return isTaken;
      },
      onCopy: () => latest.current.onCopy?.() === true,
      onFocus: noteTerminalFocus,
      onKey: () => {
        noteTypingActivity();
        latest.current.onKey?.();
      },
      takesKey: (key) => latest.current.takesKey?.(key) === true,
      onFocusIn: () => latest.current.onFocusIn?.(),
      onEsc: () => latest.current.onEsc?.() === true,
      onOwnMessage: (direction) => latest.current.onOwnMessage?.(direction) === true,
      metaChordIsLive: (ch) => latest.current.metaChordIsLive?.(ch) ?? true,
      takesText: () => latest.current.takesText?.() === true,
      isAsked: () => latest.current.isAsked?.() === true,
      isBoxMenu: () => latest.current.isBoxMenu?.() === true,
      ...(latest.current.find !== undefined ? { find: latest.current.find } : {}),
    });
    installed.current = guard;
    const uninstall = installTerminalInputGuard(emitter as unknown as GuardableEmitter, guard, (error) => {
      try {
        latest.current.onListenerError?.(error);
      } catch {
        // The reporter must never become the next failure on the input path.
      }
    }, () => latest.current.onEnterDropped?.(), (isSlow) => latest.current.onSlowPaste?.(isSlow), {
      isHere: () => latest.current.chatForWheel?.isHere() === true,
      scroll: (rows) => latest.current.chatForWheel?.scroll(rows),
    }, painter.keyCame);
    return () => {
      if (installed.current === guard) { installed.current = undefined; }
      uninstall();
      painter.stop();
    };
  }, [emitter, isActive, paintPending]);
  return handle.current;
}
