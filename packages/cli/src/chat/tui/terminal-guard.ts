/**
 * Puts the terminal right when the full-screen chat is gone without a word: out of memory, an abort inside Node, a hard
 * kill. Then nothing of Omega runs any more, and the shell would stand on the chat's screen with the mouse still
 * reporting. A small `sh` waits at the end of a pipe. A chat that ends in order tells it so; when the pipe just closes, it
 * switches everything back and writes what the chat had last kept for the shell. Not on Windows, which has no `sh`.
 */
import type { Writable } from "node:stream";
import { ON_WINDOWS, spawn } from "../../own-programs.js";
import { MARKING_DISABLE } from "./mouse.js";
import { KEYBOARD_ENHANCE_DISABLE } from "./terminal-input.js";

/** Everything the full-screen chat switches on, switched off: keys, paste, the mouse, colours, its screen, the cursor. */
export const TERMINAL_RESTORE = `${MARKING_DISABLE}${KEYBOARD_ENHANCE_DISABLE}\x1b[?2004l\x1b[?7h\x1b[0m\x1b[H\x1b[J\x1b[?1049l\x1b[?25h`;

const DONE = "done";
/** Longer words are cut from the front: a shell reads its line byte by byte. */
const MOST_CHARACTERS = 16_000;

/** `$1`: what switches the terminal back. Lines on stdin: words for `printf %b`, or `done`. It outlives a hang-up. */
const SCRIPT = `trap '' HUP INT QUIT TERM; words=; while IFS= read -r line; do [ "$line" = ${DONE} ] && exit 0; words=$line; done; { printf '%b' "$1"; printf '%b' "$words"; } > /dev/tty`;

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
  /** The chat gives the terminal back itself. */
  readonly end: () => void;
}

const NONE: TerminalGuard = { keep() {}, end() {} };

export function guardTerminal(restore: string, start: typeof spawn = spawn): TerminalGuard {
  if (ON_WINDOWS) return NONE;
  let pipe: Writable | undefined;
  try {
    const child = start("sh", ["-c", SCRIPT, "omega-terminal-guard", printfText(restore)], {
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
  return {
    keep: (words) => {
      const line = printfText(
        words.length > MOST_CHARACTERS ? `\u2026${words.slice(-MOST_CHARACTERS)}` : words,
      );
      if (line === kept) return;
      kept = line;
      pipe?.write(`${line}\n`);
    },
    end: () => {
      pipe?.end(`${DONE}\n`);
      pipe = undefined;
    },
  };
}

let current: TerminalGuard = NONE;

/** The guard of this chat, for the App. */
export function terminalGuard(): TerminalGuard {
  return current;
}

export function setTerminalGuard(guard: TerminalGuard = NONE): void {
  current.end();
  current = guard;
}
