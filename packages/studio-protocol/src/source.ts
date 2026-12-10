// A node's own code over `/studio/v1` (beyond LangGraph Studio, which edits prompts but never code): one concern, the
// shapes. `GET /studio/v1/entries/{entryId}/nodes/{nodeId}/source` answers the project file that holds the node's code
// (a tool step's tool, an agent step's agent, else the step itself) with where in it the node's code is. `PUT` on the
// same path writes the whole file back, only while the file still has the hash the page read (`baseHash`), and keeps
// what it replaced so `POST …/source/undo` can put it back while nothing else changed the file. The browser never
// names a path: the server finds the file from the entry's module, inside the project only. Nothing is executed by
// these routes; `omega dev` reloads its worker on the saved file as it does on any save in your editor.
//
// Browser-safe: types, parsers and the line diff both sides count changes with (calm rule 16: every number derived).

import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";

/** The capability flag: `omega dev` on this machine, with its worker, serving the project's files. */
export const STUDIO_SOURCE_EDIT_CAPABILITY = "source-edit";
/** The largest file Studio reads or writes (bytes of UTF-8). */
export const STUDIO_SOURCE_LIMIT_BYTES = 1_000_000;

/** Where in the file the node's own code is: character offsets (`start` inclusive, `end` exclusive) and lines (1-based). */
export interface StudioSourceRange {
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly endLine: number;
}

/** What the range holds: the tool a tool step calls, the agent an agent step runs, the step itself, or (not found) the module. */
export type StudioSourceKind = "tool" | "agent" | "step" | "module";

/** The last save Studio made to a file that undo can put back (the file has this hash while it is Studio's save). */
export interface StudioSourceUndo {
  readonly hash: string;
  readonly savedAt: string;
}

/** A node's editable project file, current content hash, source range and available undo state. */
export interface StudioNodeSource {
  readonly entryId: string;
  readonly nodeId: string;
  /** The file, relative to the project folder, with `/` separators. */
  readonly file: string;
  readonly language: "typescript" | "javascript";
  /** The whole file. */
  readonly content: string;
  /** `sha256:<hex>` of the file's bytes as read. */
  readonly hash: string;
  readonly kind: StudioSourceKind;
  /** The name the code has in the file (`checkOrder`); null for a step or the module. */
  readonly symbol: string | null;
  /** The node's own code; null when Studio could not find it (the whole module is shown, and the page says so). */
  readonly range: StudioSourceRange | null;
  readonly undo: StudioSourceUndo | null;
}

/** `PUT …/source`: the whole new file, and the hash of the file it was edited from. */
export interface StudioSourceSaveRequest {
  readonly baseHash: string;
  readonly content: string;
}

/** `POST …/source/undo`: the hash the file has now (the save to undo). */
export interface StudioSourceUndoRequest {
  readonly hash: string;
}

/** A save or an undo, written. */
export interface StudioSourceSaved {
  readonly file: string;
  /** The file's hash now, and before this write. */
  readonly hash: string;
  readonly previousHash: string;
  readonly changes: StudioLineChangeCount;
  /** What undo would put back now; null after an undo with nothing older to put back. */
  readonly undo: StudioSourceUndo | null;
}

/** Exact numbers of added and removed lines in a source save or undo. */
export interface StudioLineChangeCount {
  readonly added: number;
  readonly removed: number;
}

const HASH = /^sha256:[0-9a-f]{64}$/;

function strictObject(value: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_request", `${what} must be a JSON object`, 400);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_request", `${what} cannot set ${unknown}`, 400, { field: unknown });
  return value;
}

function hashField(value: unknown, field: string, what: string): string {
  if (typeof value !== "string" || !HASH.test(value)) {
    throw new StudioProtocolError("invalid_request", `${what} ${field} must be the sha256:<hex> hash Studio gave the file`, 400, { field });
  }
  return value;
}

/** Validate a whole-file save's base hash, allowed fields and UTF-8 size before the server checks freshness. */
export function parseStudioSourceSaveRequest(value: unknown): StudioSourceSaveRequest {
  const body = strictObject(value, "source save", ["baseHash", "content"]);
  const baseHash = hashField(body.baseHash, "baseHash", "source save");
  if (typeof body.content !== "string") throw new StudioProtocolError("invalid_request", "source save content must be the whole file as a string", 400, { field: "content" });
  if (utf8Length(body.content) > STUDIO_SOURCE_LIMIT_BYTES) {
    throw new StudioProtocolError("invalid_request", `source save content is over ${STUDIO_SOURCE_LIMIT_BYTES} bytes`, 400, { field: "content" });
  }
  return { baseHash, content: body.content };
}

/** Validate the current-file hash supplied for a source undo request. */
export function parseStudioSourceUndoRequest(value: unknown): StudioSourceUndoRequest {
  const body = strictObject(value, "source undo", ["hash"]);
  return { hash: hashField(body.hash, "hash", "source undo") };
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; index += 1; }
    else bytes += 3;
  }
  return bytes;
}

// ---- The line diff (one implementation, so the page's "+N −M" and the server's counts always agree) -------------------

/** One line of a diff: kept (` `), removed (`-`) or added (`+`), with its line numbers before and after. */
export interface StudioDiffLine {
  readonly kind: " " | "-" | "+";
  readonly text: string;
  readonly before: number | null;
  readonly after: number | null;
}

/** Contiguous changed lines and their surrounding unchanged context in a source diff. */
export interface StudioDiffHunk {
  readonly lines: readonly StudioDiffLine[];
}

/** A source diff's contextual hunks and exact added/removed line counts. */
export interface StudioLineDiff extends StudioLineChangeCount {
  readonly hunks: readonly StudioDiffHunk[];
}

/** The middle a diff aligns line by line; past this many cells it is one block replaced (still exact, just coarser). */
const ALIGN_LIMIT = 4_000_000;

/** Lines of `before` and `after` that differ, with `context` unchanged lines around each change. */
export function diffStudioSourceLines(before: string, after: string, context = 3): StudioLineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const middle = align(a.slice(head, a.length - tail), b.slice(head, b.length - tail));
  const all: StudioDiffLine[] = [];
  for (let index = 0; index < head; index += 1) all.push({ kind: " ", text: a[index]!, before: index + 1, after: index + 1 });
  let i = head;
  let j = head;
  for (const op of middle) {
    if (op === " ") { all.push({ kind: " ", text: a[i]!, before: i + 1, after: j + 1 }); i += 1; j += 1; }
    else if (op === "-") { all.push({ kind: "-", text: a[i]!, before: i + 1, after: null }); i += 1; }
    else { all.push({ kind: "+", text: b[j]!, before: null, after: j + 1 }); j += 1; }
  }
  for (let index = 0; index < tail; index += 1) all.push({ kind: " ", text: a[i + index]!, before: i + index + 1, after: j + index + 1 });
  const added = all.filter((line) => line.kind === "+").length;
  const removed = all.filter((line) => line.kind === "-").length;
  return { added, removed, hunks: hunksOf(all, context) };
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** An edit script for the middle: the longest common subsequence of lines, removals before additions in each change. */
function align(a: readonly string[], b: readonly string[]): Array<" " | "-" | "+"> {
  if (a.length === 0) return b.map(() => "+");
  if (b.length === 0) return a.map(() => "-");
  if (a.length * b.length > ALIGN_LIMIT) return [...a.map(() => "-" as const), ...b.map(() => "+" as const)];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const ops: Array<" " | "-" | "+"> = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { ops.push(" "); i += 1; j += 1; }
    else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) { ops.push("-"); i += 1; }
    else { ops.push("+"); j += 1; }
  }
  while (i < a.length) { ops.push("-"); i += 1; }
  while (j < b.length) { ops.push("+"); j += 1; }
  return ops;
}

function hunksOf(lines: readonly StudioDiffLine[], context: number): StudioDiffHunk[] {
  const changed = lines.map((line, index) => (line.kind === " " ? -1 : index)).filter((index) => index >= 0);
  const hunks: StudioDiffHunk[] = [];
  let start = -1;
  let end = -1;
  for (const index of changed) {
    if (start >= 0 && index - context <= end + 1) { end = Math.min(lines.length - 1, index + context); continue; }
    if (start >= 0) hunks.push({ lines: lines.slice(start, end + 1) });
    start = Math.max(0, index - context);
    end = Math.min(lines.length - 1, index + context);
  }
  if (start >= 0) hunks.push({ lines: lines.slice(start, end + 1) });
  return hunks;
}

/** The file with the node's code (the range) replaced by `code`: what the page saves after editing only the node's code. */
export function spliceStudioSource(content: string, range: Pick<StudioSourceRange, "start" | "end">, code: string): string {
  if (range.start < 0 || range.end < range.start || range.end > content.length) {
    throw new StudioProtocolError("invalid_request", "the source range does not fit the file", 400);
  }
  return content.slice(0, range.start) + code + content.slice(range.end);
}
