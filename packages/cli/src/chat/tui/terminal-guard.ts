/**
 * Puts the terminal right when the full-screen chat is gone without a word: out of memory, an abort inside Node, a hard
 * kill. Then nothing of Omega runs any more, and the shell would stand on the chat's screen with the mouse still
 * reporting. A small `sh` waits at the end of a pipe. A chat that ends in order tells it so; when the pipe just closes, it
 * switches everything back and writes what the chat had last kept for the shell. Not on Windows, which has no `sh`.
 */
import type { Writable } from "node:stream";
import { closeSync, openSync } from "node:fs";
import { ON_WINDOWS, spawn, spawnSync } from "../../own-programs.js";
import { MARKING_DISABLE } from "./mouse.js";
import { FOCUS_DISABLE } from "./terminal-focus.js";
import { KEYBOARD_ENHANCE_DISABLE } from "./terminal-input.js";

/** Everything the full-screen chat switches on, switched off: keys, paste, the mouse, colours, its screen, the cursor. */
export const TERMINAL_RESTORE = `${FOCUS_DISABLE}${MARKING_DISABLE}${KEYBOARD_ENHANCE_DISABLE}\x1b[?2004l\x1b[?7h\x1b[0m\x1b[H\x1b[J\x1b[?1049l\x1b[0 q\x1b[?25h`;

const DONE = "done";
/** Longer words are cut from the front: a shell reads its line byte by byte. */
const MOST_CHARACTERS = 16_000;

/** Begins the line for the pictures. Words never begin so: every backslash of theirs is written as a number. */
const PICTURES = "\\p";

/**
 * `$1`: what switches the terminal back. Lines on stdin: words for `printf %b`, what gives pictures back (first, on the screen where they stand), or
 * `done`. It outlives a hang-up. All of it is one print: the shell says "Killed" at the same moment, and that would stand in the middle.
 * After `done` it changes nothing: another guard has taken its place while the chat still reads single keys, or the chat has given the terminal
 * back itself and the shell may be reading already.
 */
const SCRIPT = `trap '' HUP INT QUIT TERM; saved=$2; [ -n "$saved" ] || saved=$(stty -g < /dev/tty 2>/dev/null || true); restore_tty() { if [ -n "$saved" ] && stty "$saved" < /dev/tty 2>/dev/null; then :; else stty sane < /dev/tty 2>/dev/null || true; fi; }; words=; pictures=; while IFS= read -r line; do case "$line" in '${DONE}') exit 0;; '${PICTURES}'*) pictures="\${line#??}";; *) words=$line;; esac; done; restore_tty; printf '%b%b%b' "$pictures" "$1" "$words" > /dev/tty`;

/** Text for `printf %b`: one line, and nothing in it is an order to the shell. */
function printfText(text: string): string {
  return text
    .replaceAll("\\", "\\0134")
    .replaceAll("\n", "\\0012")
    .replace(
      /[\u0000-\u001F\u007F]/gu,
      (sign) => `\\0${sign.charCodeAt(0).toString(8).padStart(3, "0")}`,
    );
}

export interface TerminalGuard {
  /** What stands in the shell when the chat is gone without a word. The newest counts. */
  readonly keep: (words: string) => void;
  /** What gives the pictures back that the terminal has now; empty when it has none. The newest counts. */
  readonly pictures: (back: string) => void;
  /** The chat gives the terminal back itself. */
  readonly end: () => void;
}

const NONE: TerminalGuard = { keep() {}, pictures() {}, end() {} };

/** Snapshot the controlling terminal before Ink can enable raw mode. */
function terminalSettings(): string | undefined {
  if (ON_WINDOWS) return undefined;
  let tty: number | undefined;
  try {
    tty = openSync("/dev/tty", "r");
    const result = spawnSync("stty", ["-g"], {
      stdio: [tty, "pipe", "ignore"],
      encoding: "utf8",
    });
    const saved = typeof result.stdout === "string" ? result.stdout.trim() : "";
    return /^[0-9a-f:]+$/iu.test(saved) ? saved : undefined;
  } catch {
    return undefined;
  } finally {
    if (tty !== undefined) {
      try { closeSync(tty); } catch { /* terminal may already be gone */ }
    }
  }
}

export function guardTerminal(restore: string, start: typeof spawn = spawn, saved = terminalSettings()): TerminalGuard {
  if (ON_WINDOWS) return NONE;
  let pipe: Writable | undefined;
  try {
    // Without Omega's name: whoever ends everything of that name (`pkill -9 -f omega`) needs the guard most.
    const child = start("sh", ["-c", SCRIPT, "terminal-guard", printfText(restore), saved ?? ""], {
      stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: process.env.PATH ?? "" },
    });
    child.on("error", () => {
      pipe = undefined;
    });
    child.unref();
    pipe = child.stdin ?? undefined;
    pipe?.on("error", () => {
      pipe = undefined;
    });
    (pipe as { unref?: () => void } | undefined)?.unref?.();
  } catch {
    return NONE; // no `sh`: as it was before
  }
  let kept = "";
  let backs = "";
  return {
    keep: (words) => {
      const line = printfText(
        words.length > MOST_CHARACTERS ? `\u2026${words.slice(-MOST_CHARACTERS)}` : words,
      );
      if (line === kept) return;
      kept = line;
      pipe?.write(`${line}\n`);
    },
    pictures: (back) => {
      const line = printfText(back);
      if (line === backs) return;
      backs = line;
      pipe?.write(`${PICTURES}${line}\n`);
    },
    end: () => {
      pipe?.end(`${DONE}\n`);
      pipe = undefined;
    },
  };
}

let current: TerminalGuard = NONE;
let savedForScreen: string | undefined;

/** The guard of this chat, for the App. */
export function terminalGuard(): TerminalGuard {
  return current;
}

export function setTerminalGuard(guard: TerminalGuard = NONE): void {
  const previous = current;
  current = guard;
  guarded = undefined;
  if (guard === NONE) savedForScreen = undefined;
  // Install the replacement before ending the old pipe: a crash during handoff still has a guard.
  previous.end();
}

let guarded: string | undefined;
/** Guards the screen that is up, from its first picture on. Each guard is a program of its own, so there is a new one only for another way back. */
export function guardScreen(restore: string): void {
  if (restore === guarded) return;
  savedForScreen ??= terminalSettings();
  setTerminalGuard(guardTerminal(restore, spawn, savedForScreen));
  guarded = restore;
}
