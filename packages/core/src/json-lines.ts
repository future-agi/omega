/**
 * JSON messages that travel one per line, as MCP does over standard streams. Only "\n" ends a line, with an optional
 * "\r" before it. `node:readline` is not used for them: it also ends a line at a "\r" alone, which JSON allows between
 * two tokens, and in newer Node versions at U+2028 and U+2029, which JSON allows inside a string.
 */
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { regExpReplacer } from "./own-fields.js";

const escapeLineSeparators = regExpReplacer(/[\u2028\u2029]/gu, (character) =>
  character === "\u2028" ? "\\u2028" : "\\u2029",
);

/** `value` as one line of JSON. U+2028 and U+2029 are written as escapes, so a reader that ends lines at them still gets the whole message. */
export function jsonLine(value: unknown): string {
  return `${escapeLineSeparators(JSON.stringify(value))}\n`;
}

/** Emits "line" for each line, without its end, and "close" once: when the input has ended, or at `close()`. */
export interface LineReader extends EventEmitter<{ line: [string]; close: [] }> {
  /** Stops reading and pauses the input. Nothing is emitted after "close". */
  close(): void;
}

/** Reads `input` line by line. A character may be cut between two chunks, and a last line needs no "\n". */
export function readLines(input: NodeJS.ReadableStream): LineReader {
  const events = new EventEmitter<{ line: [string]; close: [] }>();
  const decoder = new StringDecoder("utf8");
  // The parts of the line that has not ended yet. They are joined once, so a long line costs no more than its length.
  let parts: string[] = [];
  let open = true;
  const endLine = (last: string): void => {
    const line = [...parts, last].join("");
    parts = [];
    events.emit("line", line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const take = (text: string): void => {
    let start = 0;
    for (let end = text.indexOf("\n"); open && end !== -1; end = text.indexOf("\n", start)) {
      const last = text.slice(start, end);
      start = end + 1;
      endLine(last);
    }
    if (open && start < text.length) parts.push(text.slice(start));
  };
  const onData = (chunk: string | Buffer): void => take(decoder.write(chunk));
  const onEnd = (): void => {
    take(decoder.end());
    if (open && parts.length > 0) endLine("");
    close();
  };
  const close = (): void => {
    if (!open) return;
    open = false;
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
    events.emit("close");
  };
  input.on("data", onData);
  input.on("end", onEnd);
  input.resume();
  return Object.assign(events, { close });
}
