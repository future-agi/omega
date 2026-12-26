/**
 * One answer line at a terminal without the full screen: when a question may be asked there, and how its answer is read. In a file of
 * its own, for commands outside the chat ask questions too and need nothing of the question about a folder.
 */
import { createInterface } from "node:readline";
import { askAgainAfterStop } from "../after-stop.js";
import { endWithClosedTerminal } from "../broken-pipe.js";
import { ciEnvironment } from "../cli-headless-exit.js";
import { attachPasteInput, insertPaste } from "./pasted-input.js";
import type { ChatCommandIo } from "./types.js";

/**
 * Whether this line-mode launch asks the trust card: a person at a terminal, not `--json` and not a one-turn prompt.
 * An injected `readControlLine` is the terminal's answer line (tests); otherwise stdin and stdout must be a terminal
 * and stdin must not be injected.
 */
export function lineModeTrustCardAsks(
  io: ChatCommandIo,
  input: { readonly json: boolean; readonly oneShot: boolean },
): boolean {
  if (input.json || input.oneShot || io.oneShot === true || ciEnvironment(io.env ?? process.env))
    return false;
  if (io.readControlLine !== undefined) return io.isTty === true;
  return (
    io.stdin === undefined &&
    io.isTty !== false &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true
  );
}

/** How long the terminal must stay quiet before a question is shown, and the longest wait for that. */
const QUIET_INPUT_MS = 60;
const QUIET_INPUT_LIMIT_MS = 1_000;
/**
 * Drop what was typed before a question is on the screen: it cannot be an answer to it. Resolves `false` when Ctrl-C or
 * Ctrl-D was among it, which answers nothing. `keepRaw` leaves the terminal in raw mode for the question that follows at
 * once: in line mode a Ctrl-D typed between the two would be lost, and a Ctrl-C would end the process without its last words.
 */
export async function typedNothingToStop(
  input: NodeJS.ReadStream,
  quietMs: number = QUIET_INPUT_MS,
  keepRaw = false,
): Promise<boolean> {
  if (input.isTTY !== true) return true;
  let stopped = false;
  await new Promise<void>((resolve) => {
    let quiet = setTimeout(finish, quietMs);
    const limit = setTimeout(finish, QUIET_INPUT_LIMIT_MS);
    function drop(chunk: Buffer | string): void {
      if (/[\u0003\u0004]/u.test(chunk.toString())) stopped = true;
      clearTimeout(quiet);
      quiet = setTimeout(finish, quietMs);
    }
    function finish(): void {
      clearTimeout(quiet);
      clearTimeout(limit);
      input.off("data", drop);
      input.pause();
      if (stopped || !keepRaw) input.setRawMode(false);
      resolve();
    }
    // Raw mode also hands over a line that has no Enter yet, which would otherwise be the start of the answer.
    input.setRawMode(true);
    input.on("data", drop);
    input.resume();
  });
  return !stopped;
}

/**
 * The card's answer line: `io.readControlLine` when given, else one readline question on the terminal. `freshOnly` is
 * for a question that comes up while the chat starts: only what is typed after it is shown counts. `signal` withdraws the
 * question: it has no answer then.
 */
export function lineModeTrustAnswerReader(
  io: ChatCommandIo,
  write: (text: string) => void,
  options: { readonly freshOnly?: boolean; readonly signal?: AbortSignal } = {},
): (question: string, card?: () => void) => Promise<string | undefined> {
  const readControlLine = io.readControlLine;
  if (readControlLine !== undefined) {
    return async (question) => {
      write(question);
      try {
        return await readControlLine();
      } catch {
        return undefined;
      }
    };
  }
  return async (question, card) =>
    options.freshOnly === true && !(await typedNothingToStop(process.stdin, QUIET_INPUT_MS, true))
      ? undefined
      : await new Promise<string | undefined>((resolve) => {
          const rl = createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true,
          });
          endWithClosedTerminal(rl);
          let settled = false;
          const settle = (answer: string | undefined): void => {
            if (settled) return;
            settled = true;
            rl.close();
            resolve(answer);
          };
          if (options.signal?.aborted === true) {
            settle(undefined);
            return;
          }
          options.signal?.addEventListener("abort", () => settle(undefined), { once: true });
          rl.once("close", () => settle(undefined)); // end of input, or the window closed
          rl.once("SIGINT", () => settle(undefined)); // Ctrl-C decides nothing
          const open = {};
          askAgainAfterStop(rl, () => card);
          attachPasteInput(rl, {
            openQuestion: () => open,
            onPaste: ({ text }) => insertPaste(rl, text),
            onRefused: () => {
              write("  Pasted lines are not used as an answer.\n");
              rl.prompt(true);
            },
          });
          rl.question(question, (answer) => settle(answer));
        });
}
