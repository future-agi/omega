/**
 * What is typed or pasted while the full-screen chat starts is not written by the terminal itself. It came up twice, once there
 * and once in the message box, and a pasted key stood above the chat for good.
 *
 * Only the echo is switched off, with `stty`: the raw mode of Node takes Ctrl-C away as well, and that has to end a slow start at
 * once. Nothing typed is lost, the message box gets all of it. When this process ends, Node puts the terminal back as it found it.
 */
import { spawnSync } from "./own-programs.js";

/** Where Linux and macOS have it. No name that is looked for on PATH, which an open folder can be part of. */
const STTY = "/bin/stty";
/** A start without a screen, or with an answer that another program reads. */
const NO_SCREEN: ReadonlySet<string> = new Set([
  ...["--help", "-h", "--json", "--events", "--classic", "--no-tui"],
  ...["-p", "--prompt", "--print", "--"],
]);

let isHeld = false;

function stty(word: "echo" | "-echo"): boolean {
  // In the background a program that changes the terminal is stopped, so it gets no second.
  const done = spawnSync(STTY, [word], {
    stdio: ["inherit", "ignore", "ignore"],
    timeout: 500,
    killSignal: "SIGKILL",
  });
  return done.status === 0;
}

/** Whether this start comes to the full screen, as far as its words say. `omega` alone reads `omega chat` by now (index.ts). */
export function comesToTheScreen(input: {
  readonly argv: readonly string[];
  readonly isTerminal: boolean;
  readonly term: string | undefined;
  readonly platform: NodeJS.Platform;
}): boolean {
  // Windows writes nothing before a program reads.
  if (!input.isTerminal || input.platform === "win32" || input.term === "dumb") return false;
  const args = input.argv.slice(2);
  return args[0] === "chat" && !args.some((arg) => NO_SCREEN.has(arg));
}

export function holdTyping(): void {
  if (!isHeld) isHeld = stty("-echo");
}

/** For a start that goes another way after all. */
export function showTyping(): void {
  if (!isHeld) return;
  isHeld = false;
  stty("echo");
}

/**
 * The screen reads the keys from now on. When it gives the terminal away for the first time, to an editor, to the shell or at
 * its end, the terminal writes again what is typed.
 */
export function showTypingBehindScreen(
  input: Pick<NodeJS.ReadStream, "setRawMode"> = process.stdin,
): void {
  if (!isHeld) return;
  const own = input.setRawMode;
  input.setRawMode = function (this: NodeJS.ReadStream, isRaw: boolean) {
    const stream = own.call(this, isRaw);
    if (!isRaw) {
      input.setRawMode = own;
      showTyping();
    }
    return stream;
  };
}

if (
  comesToTheScreen({
    argv: process.argv,
    isTerminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
    term: process.env["TERM"],
    platform: process.platform,
  })
)
  holdTyping();
