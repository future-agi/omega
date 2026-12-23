import { readFileSync } from "node:fs";

/**
 * A project file's text in any encoding Windows writes: PowerShell 5.1 saves UTF-16 with `>` and Out-File, and UTF-8 with a byte
 * order mark with `-Encoding UTF8`. The mark is not part of the text. agent-server keeps its own copy of this function.
 */
export function decodeProjectText(bytes: Uint8Array): string {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  return new TextDecoder(encoding).decode(bytes);
}

export function readProjectText(file: string): string {
  return decodeProjectText(readFileSync(file));
}

/** JSON.parse of a project file. A SyntaxError always names its place, so jsonParseReason can show the line and column. */
export function readProjectJson(file: string): unknown {
  const text = readProjectText(file);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw unexpectedToken(error) ? placed(text) : error;
  }
}

/** V8 names no place for this one kind of error. */
function unexpectedToken(error: unknown): boolean {
  return error instanceof SyntaxError && error.message.startsWith("Unexpected token");
}

/** The shortest start of the text that already has the error ends with the character it is about. */
function placed(text: string): SyntaxError {
  let without = 0,
    withError = text.length;
  while (withError - without > 1) {
    const middle = Math.floor((without + withError) / 2);
    let found = false;
    try {
      JSON.parse(text.slice(0, middle));
    } catch (error) {
      found = unexpectedToken(error);
    }
    if (found) withError = middle;
    else without = middle;
  }
  const before = text.slice(0, withError - 1);
  return new SyntaxError(
    `Unexpected token in JSON at position ${before.length} (line ${before.split("\n").length} column ${before.length - before.lastIndexOf("\n")})`,
  );
}
