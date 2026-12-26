/**
 * `npm test | omega chat -p`: the whole of what comes through the pipe is one message, with its line breaks. It is what a program
 * wrote and not what a person typed, so a first line such as `/exit` or `!rm` is text (`messageOnly` in chat/types.ts).
 */
import { stopStartupProgress } from "../startup-progress.js";
import { NO_MESSAGE } from "./launch-args.js";

/** A program can work long before it writes: after `sayMs` one line says what is waited for, after `endMs` a silent pipe is given up. */
const WAITS = { sayMs: 3_000, endMs: 60_000 };
const MOST_BYTES = 10 * 1024 * 1024;

/** The text, or why there is none. */
export interface PipedMessage {
  readonly text?: string;
  readonly problem?: string;
}

export async function readPipedMessage(
  input: NodeJS.ReadableStream & { destroy?: () => unknown } = process.stdin,
  say: (line: string) => void = (line) => void process.stderr.write(line),
  waits = WAITS,
): Promise<PipedMessage> {
  const parts: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve) => {
    const waiting = setTimeout(() => {
      stopStartupProgress(); // or the line lands on the end of its line
      say("Waiting for your message from the pipe.\n");
    }, waits.sayMs);
    const end = (): void => {
      clearTimeout(waiting);
      clearTimeout(silent);
      input.off("data", take);
      resolve();
    };
    // Only for the first sign of life. What has begun is read to its end, however long the program pauses.
    const silent = setTimeout(end, waits.endMs);
    const take = (part: Buffer | string): void => {
      clearTimeout(waiting);
      clearTimeout(silent);
      parts.push(Buffer.from(part as string));
      size += parts.at(-1)!.length;
      if (size > MOST_BYTES) end();
    };
    input.on("data", take);
    for (const event of ["end", "error", "close"]) input.once(event, end);
  });
  input.destroy?.(); // one that is still open must not keep this process
  if (size > MOST_BYTES)
    return { problem: "The message from the pipe is longer than 10 MB, so it was not sent." };
  const text = decoded(Buffer.concat(parts));
  return text.trim() === "" ? { problem: NO_MESSAGE } : { text };
}

/** PowerShell writes UTF-16, with its mark or, from a pipe, without one. The mark itself is no text. */
function decoded(bytes: Buffer): string {
  const [first, second] = bytes;
  const isBig = first === 0xfe && second === 0xff;
  const isLittle = (first === 0xff && second === 0xfe) || hasZeros(bytes);
  return new TextDecoder(isBig ? "utf-16be" : isLittle ? "utf-16le" : "utf-8").decode(bytes);
}

/** Every second byte of the start is zero in most languages of Europe. No text in UTF-8 has one. */
function hasZeros(bytes: Buffer): boolean {
  const start = bytes.subarray(0, 512);
  const zeros = start.filter((byte, at) => at % 2 === 1 && byte === 0).length;
  return start.length > 1 && zeros * 4 > start.length;
}
