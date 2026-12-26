/**
 * Lines that an earlier version wrote with a key or a password of this process in them, in a file to which several windows append.
 * Each such line is masked where it stands and filled up with blanks to its old length, which JSON does not mind. So nothing
 * else in the file moves, and what another window appends meanwhile is not lost.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { regExpTest } from "../own-fields.js";
import { heldSecretValuesNow, maskedJsonLine } from "./known-secret-values.js";

/**
 * An ordinary word is a password in many projects, `DB_PASSWORD=postgres`. It keeps no secret, and without it "how does postgres
 * store rows" would be lost for good, in the lines of all projects.
 */
const IS_A_WORD = /^\p{L}{1,16}$/u;

/** The keys and passwords of this process that may not stand in a file of what a person has typed. */
const valuesToHide = (): readonly string[] =>
  heldSecretValuesNow().filter((value) => !regExpTest(IS_A_WORD, value));

/** A line for such a file, see {@link maskedJsonLine}. */
export const typedJsonLine = (value: unknown): string | undefined =>
  maskedJsonLine(value, valuesToHide);

/** Reading more than this would hold up the chat. */
const MOST_BYTES = 256 * 1024 * 1024;
const LINE_END = 0x0a;
const BACKSLASH = 0x5c;

/** With which values each file was looked through. The lines of this process are masked, so once is enough for the same ones. */
const lookedThrough = new Map<string, string>();

/** Never throws: a file that cannot be changed stays as it is. */
export function maskLinesInPlace(file: string): void {
  try {
    const values = valuesToHide();
    const known = createHash("sha256").update(JSON.stringify(values)).digest("hex");
    if (lookedThrough.get(file) === known) return;
    if (values.length > 0) maskIn(file, values);
    lookedThrough.set(file, known);
  } catch {
    // not there yet, or not ours to write
  }
}

function maskIn(file: string, values: readonly string[]): void {
  const fd = openSync(file, "r+");
  try {
    const state = fstatSync(fd);
    if (!state.isFile() || state.size > MOST_BYTES) return;
    const bytes = readFileSync(fd);
    for (const [start, end] of linesWith(bytes, values)) {
      const line = maskedLine(bytes.subarray(start, end), values);
      if (line !== undefined) writeSync(fd, line, 0, line.length, start);
    }
  } finally {
    closeSync(fd);
  }
}

/** As JSON writes it inside a text. */
const inJson = (value: string): Buffer => Buffer.from(JSON.stringify(value).slice(1, -1), "utf8");

/** The whole lines in which one of `values` stands. The last one can still be on its way from another window. */
function linesWith(bytes: Buffer, values: readonly string[]): ReadonlyMap<number, number> {
  const lines = new Map<number, number>();
  for (const value of values.map(inJson)) {
    for (let at = bytes.indexOf(value); at >= 0; ) {
      const end = bytes.indexOf(LINE_END, at);
      if (end < 0) break;
      lines.set(bytes.lastIndexOf(LINE_END, at) + 1, end);
      at = bytes.indexOf(value, end);
    }
  }
  return lines;
}

/** The same number of bytes. Undefined for a line that is no JSON. */
function maskedLine(line: Buffer, values: readonly string[]): Buffer | undefined {
  let masked: string | undefined;
  try {
    masked = typedJsonLine(JSON.parse(line.toString("utf8")));
  } catch {
    return undefined;
  }
  if (masked === undefined) return undefined;
  const room = line.length - Buffer.byteLength(masked, "utf8");
  if (room >= 0) return Buffer.from(masked + " ".repeat(room), "utf8");
  // The mark is longer than what it hides.
  const starred = Buffer.from(line);
  for (const value of values.map(inJson)) {
    for (let at = starred.indexOf(value); at >= 0; at = starred.indexOf(value, at + 1))
      if (!isEscaped(starred, at)) starred.fill("*", at, at + value.length);
  }
  return starred;
}

/** Whether the sign at `at` belongs to a backslash before it, as the n of a line end does. */
function isEscaped(bytes: Buffer, at: number): boolean {
  let backslashes = 0;
  while (at - backslashes > 0 && bytes[at - backslashes - 1] === BACKSLASH) backslashes += 1;
  return backslashes % 2 === 1;
}
