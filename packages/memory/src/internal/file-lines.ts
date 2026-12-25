/**
 * Reads of a file that grows without a bound, such as an append-only log, that never hold the whole file: JavaScript
 * has no text above about 512 MB, so `readFileSync(file, "utf8")` works for months and then fails at every start.
 *
 * A line feed byte is never part of another UTF-8 character, so each line can be decoded alone and gives the text it
 * has in the whole file, a byte order mark, a carriage return or a damaged byte included.
 *
 * `@omega/core` and `@omega/memory` each keep a copy of this file (packages/core/src/ and packages/memory/src/internal/),
 * because core depends on memory and a package may not import another package's sources. The test beside core's copy
 * keeps the two identical. Internal: no package index exports it.
 */
import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";

const BLOCK_BYTES = 1024 * 1024;

/** One line of a file. Its bytes are only valid until the next line is asked for. */
export interface FileLine {
  /** The line without its line feed. */
  readonly bytes: Buffer;
  /** Where the line starts in the file, in bytes. */
  readonly start: number;
  /** False for a last line that has no line feed. */
  readonly terminated: boolean;
}

/**
 * The first `size` bytes behind `fd`, by default what the file holds now: a line another process adds meanwhile is not
 * read half. Each block is only valid until the next one is asked for.
 */
export function* fileBlocksSync(fd: number, size = fstatSync(fd).size): Generator<Buffer, void> {
  const block = Buffer.allocUnsafe(Math.min(size, BLOCK_BYTES));
  for (let at = 0; at < size; ) {
    const read = readSync(fd, block, 0, Math.min(block.length, size - at), at);
    if (read <= 0) return; // the file was cut meanwhile
    yield block.subarray(0, read);
    at += read;
  }
}

/** The lines behind `fd`, one at a time. An empty line is a line; the end after a last line feed is not. */
export function* fileLinesSync(fd: number): Generator<FileLine, void> {
  let start = 0;
  let begun: Buffer[] = []; // the parts of a line that began in an earlier block
  for (const block of fileBlocksSync(fd)) {
    let from = 0;
    for (let end = block.indexOf(0x0a); end >= 0; end = block.indexOf(0x0a, from)) {
      const part = block.subarray(from, end);
      const bytes = begun.length === 0 ? part : Buffer.concat([...begun, part]);
      yield { bytes, start, terminated: true };
      start += bytes.length + 1;
      from = end + 1;
      begun = [];
    }
    if (from < block.length) begun.push(Buffer.from(block.subarray(from)));
  }
  if (begun.length > 0) yield { bytes: Buffer.concat(begun), start, terminated: false };
}

/** The SHA-256 of everything behind `fd`. */
export function fileDigestSync(fd: number): string {
  const digest = createHash("sha256");
  for (const block of fileBlocksSync(fd)) digest.update(block);
  return digest.digest("hex");
}
