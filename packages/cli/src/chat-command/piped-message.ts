/**
 * `npm test | omega chat -p`: the whole of what comes through the pipe is one message, with its line breaks. It is what a program
 * wrote and not what a person typed, so a first line such as `/exit` or `!rm` is text (`messageOnly` in chat/types.ts).
 */
import { isUtf8 } from "node:buffer";
import { stopStartupProgress } from "../startup-progress.js";
import { NO_MESSAGE } from "./launch-args.js";

/**
 * A program can work long before it writes: after `sayMs` one line says what is waited for, after `endMs` a silent pipe is given
 * up. One that has sent something is read to its end; when it is quiet for `openMs`, one line says so.
 */
const WAITS = { sayMs: 3_000, endMs: 60_000, openMs: 60_000 };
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
  const tell = (line: string): void => {
    stopStartupProgress(); // or the line lands on the end of its line
    say(`${line}\n`);
  };
  await new Promise<void>((resolve) => {
    const waiting = setTimeout(() => tell("Waiting for your message from the pipe."), waits.sayMs);
    let quiet: NodeJS.Timeout | undefined;
    let isTold = false;
    const end = (): void => {
      clearTimeout(waiting);
      clearTimeout(quiet);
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
      if (size > MOST_BYTES) return end();
      clearTimeout(quiet);
      if (isTold) return;
      quiet = setTimeout(() => {
        isTold = true;
        tell("The pipe is still open. The message goes out when it ends.");
      }, waits.openMs);
    };
    input.on("data", take);
    for (const event of ["end", "error", "close"]) input.once(event, end);
  });
  input.destroy?.(); // one that is still open must not keep this process
  if (size > MOST_BYTES)
    return { problem: "The message from the pipe is longer than 10 MB, so it was not sent." };
  const { text, isWhole } = decoded(Buffer.concat(parts));
  if (!isWhole)
    tell("Some letters from the pipe were neither UTF-8 nor UTF-16 and are replaced by \uFFFD.");
  return text.trim() === "" ? { problem: NO_MESSAGE } : { text };
}

/** PowerShell writes UTF-16, with its mark or, from a pipe, without one. The mark itself is no text. */
function decoded(bytes: Buffer): { readonly text: string; readonly isWhole: boolean } {
  const [first, second] = bytes;
  const isBig = first === 0xfe && second === 0xff;
  const isLittle = (first === 0xff && second === 0xfe) || isUtf16(bytes);
  const way = isBig ? "utf-16be" : isLittle ? "utf-16le" : "utf-8";
  try {
    return { text: new TextDecoder(way, { fatal: true }).decode(bytes), isWhole: true };
  } catch {
    return { text: new TextDecoder(way).decode(bytes), isWhole: false };
  }
}

const LINE_END = Buffer.from("\r\n", "utf16le");

/**
 * UTF-16 without its mark. PowerShell ends a text with a line end, in UTF-16 the bytes 0D 00 0A 00, which no text in UTF-8 has.
 * In Latin, Greek, Cyrillic, Hebrew and Arabic letters most second bytes are below 7. Chinese, Japanese and Korean have at least
 * a zero byte in each line end, blank and digit, and are good UTF-8 almost never by chance. A list with zeros between its parts
 * (`find -print0`, `git log -z`) is good UTF-8. A text without any zero is not known: two letters of a German word in the code
 * page of cmd.exe are often a Chinese one.
 */
function isUtf16(bytes: Buffer): boolean {
  if (bytes.length % 2 === 0 && bytes.subarray(-4).equals(LINE_END)) return true;
  const pairs = bytes.length >> 1;
  let low = 0;
  for (let at = 1; at < pairs * 2; at += 2) if (bytes[at]! < 0x07) low += 1;
  return low * 2 > pairs || (bytes.includes(0) && !isUtf8(bytes));
}
