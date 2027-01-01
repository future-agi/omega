import { execFileSync } from "../../own-programs.js";
import { CURSOR_AS_IT_WAS } from "./hardware-cursor.js";
import { FOCUS_DISABLE, FOCUS_ENABLE, noteTerminalFocus } from "./terminal-focus.js";
import { enterScreen, leaveScreen } from "./own-ground.js";
import { MARKING_DISABLE, MARKING_ENABLE, MOUSE_DISABLE, MOUSE_ENABLE } from "./mouse.js";
import {
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  stopWhenWritten,
  writeTtyControlSequence,
  type TtyControlStream,
} from "./terminal-input.js";

const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";
// Ink hides the cursor for as long as the chat runs, and in the message box it is a thin bar.
const CURSOR_SHOW = `${CURSOR_AS_IT_WAS}\x1b[?25h`;
const CURSOR_HIDE = "\x1b[?25l";

export interface TuiSuspendProcess {
  prependOnceListener(event: "SIGCONT", listener: () => void): unknown;
  kill(pid: number, signal: "SIGTSTP"): boolean;
  off?(event: "SIGCONT", listener: () => void): unknown;
}

/**
 * How long a suspend waits for the stop to take hold before it restores the TUI itself. Linux and the
 * BSDs drop SIGTSTP for an orphaned process group (`ssh -t host omega chat`, `tmux new 'omega chat'`,
 * `kitty omega`, PID 1 in `docker run -it`): kill() succeeds, nothing stops and SIGCONT never comes.
 */
export const TUI_SUSPEND_FALLBACK_MS = 250;

export interface SuspendTuiToShellOptions {
  readonly stdout?: TtyControlStream;
  readonly isRawModeSupported: boolean;
  /**
   * The terminal's own switch (`stdin.setRawMode`). The one of Ink's `useStdin` counts who asked for raw mode and
   * leaves the terminal as it is while a key hook is mounted, so after `fg` the chat would get whole lines, not keys.
   */
  readonly setRawMode: (enabled: boolean) => void;
  /** Ink's `useStdout().holdFrames`: the cursor goes below the frame, and nothing is drawn between the two calls. */
  readonly holdFrames: (held: boolean) => void;
  readonly fullscreen?: boolean;
  readonly mouseEnabled?: boolean;
  /** The mouse also reports the moves of a held button. */
  readonly marking?: boolean;
  readonly onResume: () => void;
  readonly process?: TuiSuspendProcess;
  /** Default: {@link shellCanResume}. */
  readonly canResume?: () => boolean;
}

/**
 * Whether a shell with job control can bring this process back after a stop: some process of its group has a parent
 * in another group on the same terminal. Without one (`ssh -t host omega chat`, `tmux new 'omega chat'`, a chat that
 * another program started) the system drops the stop, or nothing would ever end it. False when `ps` cannot tell.
 */
export function shellCanResume(pid = process.pid): boolean {
  if (process.platform === "win32") return false;
  try {
    const table = execFileSync("ps", ["-A", "-o", "pid,ppid,pgid,tty"], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const rows = new Map(
      table.split("\n").map((line) => {
        const [id, parent, group, tty] = line.trim().split(/\s+/u);
        return [Number(id), { parent: Number(parent), group, tty }] as const;
      }),
    );
    const own = rows.get(pid);
    return (
      own !== undefined &&
      [...rows.values()].some((row) => {
        const parent = rows.get(row.parent);
        return (
          row.group === own.group &&
          parent !== undefined &&
          parent.group !== own.group &&
          parent.tty === own.tty
        );
      })
    );
  } catch {
    return false;
  }
}

/**
 * A stop the chat did not ask for (`kill -TSTP`, `kill -STOP`) gives it no moment to hand the terminal over. The
 * shell then sets the terminal to whole lines and turns bracketed paste off, and `fg` brings neither back.
 * After any stop, Ctrl-Z too, the window may have another size: the shell got the signal for it, not the chat.
 * Returns what ends this.
 */
export function restoreTuiAfterStop(options: {
  readonly stdout: TtyControlStream & { readonly _refreshSize?: () => void };
  /** The terminal's own switch, as in {@link SuspendTuiToShellOptions.setRawMode}. */
  readonly setRawMode: (enabled: boolean) => void;
  /** False while another program, such as the person's editor, has the terminal. */
  readonly ownsTerminal: () => boolean;
}): () => void {
  const onContinue = (): void => {
    options.stdout._refreshSize?.(); // emits "resize" when the size changed
    if (!options.ownsTerminal()) return;
    // Node skips a mode it believes is set already, so switch it off first.
    options.setRawMode(false);
    options.setRawMode(true);
    writeTtyControlSequence(options.stdout, `${BRACKETED_PASTE_ENABLE}${FOCUS_ENABLE}`);
  };
  process.on("SIGCONT", onContinue);
  return () => {
    process.off("SIGCONT", onContinue);
  };
}

/** Suspend a raw-mode TUI like a normal POSIX terminal program and restore it after `fg`. */
export function suspendTuiToShell(options: SuspendTuiToShellOptions): boolean {
  const { stdout } = options;
  if (
    !options.isRawModeSupported ||
    stdout?.isTTY !== true ||
    !(options.canResume ?? shellCanResume)()
  ) {
    return false;
  }
  options.holdFrames(true);
  // A stopped process writes nothing more: the terminal has to have the last frame first.
  return stopWhenWritten(stdout, () => giveToShell(options, stdout));
}

function giveToShell(options: SuspendTuiToShellOptions, stdout: TtyControlStream): boolean {
  const signalProcess = options.process ?? process;
  let resumed = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const onContinue = (): void => {
    if (fallback !== undefined) clearTimeout(fallback);
    fallback = undefined;
    if (resumed) return;
    resumed = true;
    if (options.fullscreen === true) {
      writeTtyControlSequence(stdout, enterScreen());
    }
    writeTtyControlSequence(stdout, CURSOR_HIDE);
    writeTtyControlSequence(stdout, `${BRACKETED_PASTE_ENABLE}${FOCUS_ENABLE}`);
    enableKeyboardEnhance(stdout);
    if (options.mouseEnabled === true) {
      writeTtyControlSequence(stdout, options.marking === true ? MARKING_ENABLE : MOUSE_ENABLE);
    }
    options.setRawMode(true);
    options.holdFrames(false);
    options.onResume();
  };

  try {
    options.holdFrames(true);
    options.setRawMode(false);
    disableKeyboardEnhance(stdout, true);
    writeTtyControlSequence(stdout, `${FOCUS_DISABLE}${BRACKETED_PASTE_DISABLE}`); noteTerminalFocus(undefined);
    if (options.mouseEnabled === true) {
      writeTtyControlSequence(stdout, options.marking === true ? MARKING_DISABLE : MOUSE_DISABLE);
    }
    if (options.fullscreen === true) {
      writeTtyControlSequence(stdout, leaveScreen());
    }
    writeTtyControlSequence(stdout, CURSOR_SHOW);
    // Ahead of Ink's own SIGCONT listener, which paints: the chat must be back on its own screen first, or
    // that frame lands on the shell's.
    signalProcess.prependOnceListener("SIGCONT", onContinue);
    // Stop the whole foreground process group, as the terminal's own Ctrl-Z does: under `npx` the npm
    // parent shares the group, and stopping only omega leaves the shell waiting on a job that runs.
    if (!signalProcess.kill(0, "SIGTSTP")) {
      signalProcess.off?.("SIGCONT", onContinue);
      onContinue();
      return false;
    }
    // A stopped process runs no timers, so this fires only when the stop was dropped (or right after a
    // real resume, where `resumed` makes it a no-op).
    fallback = setTimeout(() => {
      signalProcess.off?.("SIGCONT", onContinue);
      onContinue();
    }, TUI_SUSPEND_FALLBACK_MS);
    return true;
  } catch {
    signalProcess.off?.("SIGCONT", onContinue);
    onContinue();
    return false;
  }
}
