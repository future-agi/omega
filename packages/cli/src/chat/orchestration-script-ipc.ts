/**
 * Paged framing for the orchestration child's stdio channel, used in both directions.
 *
 * A logical message is JSON text T. It travels as one or more NDJSON lines
 * `{"op":"page","id":<message id>,"seq":<page index>,"last":<bool>,"data":"<chunk of T>"}`, each chunk at most
 * {@link ORCHESTRATION_IPC_PAGE_CHARS} characters. Message ids start at 0 in each direction and go up by 1; the
 * pages of one message are contiguous; seq starts at 0 and goes up by 1; the final page has `last: true`.
 *
 * The reader is strict: a line that is not exactly a page, a page for a message other than the open one or the
 * next one, a seq gap or repeat, a message over its character, byte or page cap, a message with more values or
 * deeper nesting than its caps allow, and reassembled text that is not JSON all throw {@link OrchestrationIpcError}.
 * After the first error every later push throws too. Schema validation of the parsed message is the caller's job
 * (orchestration-script-host.ts).
 *
 * The value and depth caps are checked by a scan of each page as it arrives (outside strings, honouring escapes,
 * carried across page boundaries), so a message that would make `JSON.parse` build a huge object graph is refused
 * before it is reassembled or parsed.
 *
 * The child side of the same framing is part of ORCHESTRATION_ENGINE_CHILD_SOURCE (orchestration-script-engine.ts),
 * with the caps of {@link ORCHESTRATION_IPC_TO_CHILD_CAPS}.
 */

/** Characters of message text per page. */
export const ORCHESTRATION_IPC_PAGE_CHARS = 64 * 1024;

/**
 * The longest page line a reader takes, in characters: a full page whose every character JSON-escapes to six
 * (`\uXXXX`), plus the fixed fields.
 */
export const ORCHESTRATION_IPC_MAX_LINE_CHARS = 6 * ORCHESTRATION_IPC_PAGE_CHARS + 128;

/** The caps of one reassembled message. A cap left out is not checked. */
export interface OrchestrationPageCaps {
  /** Characters (UTF-16 code units) of reassembled JSON text. */
  readonly maxMessageChars: number;
  /** Pages of one message. */
  readonly maxPages: number;
  /**
   * Bytes of joined JSON text before parsing: one byte per code unit if every page fits in Latin-1, or two bytes
   * per code unit across the whole message if any page contains a code unit above U+00FF.
   */
  readonly maxMessageBytes?: number;
  /**
   * Opening brackets, opening braces and commas outside strings. Every value `JSON.parse` builds is the whole text,
   * an element after an opening bracket or a comma, or a member value after an opening brace or a comma, so the
   * count plus one bounds the values (and the containers) of the parse.
   */
  readonly maxValues?: number;
  /** Nesting depth of arrays and objects; the message's own top-level object is depth 1. */
  readonly maxDepth?: number;
}

/**
 * Caps on a message from the child to the host: 64 Mi characters and 64 MiB of decoded page text before JSON
 * parsing, in at most 2048 pages (twice the full pages the character cap needs, so the page cap bounds a flood of
 * small pages without being the binding cap for full ones), at most 256 Ki values and a nesting depth of 3072.
 *
 * The largest message is an engine state. Within ORCHESTRATION_SCRIPT_BOUNDS and the maxAgents ceiling of 1000,
 * one state with every bound reached at once in plain text (1000 requests with 32 Ki-character prompts, 256-character
 * keys and labels; 1000 log lines of 2048 characters; a 256 Ki-character final value) is about 35.7 M characters.
 * With every character JSON-escaped to six, all 1000 log lines (12.3 M), the final value (0.26 M) and 256 requests
 * with maximal prompts, keys and labels (51.2 M) come to about 63.7 M, under the 67.1 M character cap.
 *
 * Bytes: the plain-text state above with every prompt above U+00FF is 33.4 M characters, 66.8 MB at two bytes a
 * character, under the 67.1 MB cap. The child's 96 MiB heap holds a state's text at least twice while it pages it:
 * measured, the largest state the engine child sends with the host's node flags is 39.3 MB (200 requests with
 * fully escaped maximal prompts; 250 exhaust its heap), and with prompts above U+00FF 45.9 MB (700 requests; 800
 * exhaust it). The byte cap halves what a flood of two-byte characters makes the host buffer (128 MiB at the
 * character cap alone).
 *
 * Values: one request is an object of six members (six counted), so 1000 requests and their array count 7000; 1000
 * log lines count 1000; a final value of at most 256 Ki characters counts at most two for every three characters
 * (`[[],[],...]`), 174,762; the message and state objects count 6. That is 182,768, under the cap of 262,144.
 *
 * Depth: the realm serializes the final value with a replacer, which on the child's default stack reaches about 2190
 * levels (measured in the engine child), and the message and state objects add two. JSON.parse does not recurse, so
 * depth costs the parse little; 3072 admits every value the realm serializes and keeps a parsed value within reach of
 * the host's own recursive JSON.stringify (about 4160 levels on Node's default stack).
 *
 * Cost (measured on Node 22 with the host's default heap, scan, join and parse of one message at these caps): at most
 * about 0.7 s (an object of 262,143 distinct 250-character keys), and at most about 265 MiB of heap growth (a string
 * at the character or byte cap). Without the value and depth caps, 64 Mi characters of nested arrays took 13 s and
 * about 1.9 GB; with them that message is refused at its first page.
 */
export const ORCHESTRATION_IPC_FROM_CHILD_CAPS: OrchestrationPageCaps = Object.freeze({
  maxMessageChars: 64 * 1024 * 1024,
  maxPages: 2048,
  maxMessageBytes: 64 * 1024 * 1024,
  maxValues: 256 * 1024,
  maxDepth: 3072
});

/**
 * Caps on a message from the host to the child: 4 Mi characters in at most 128 pages (twice the full pages).
 *
 * The largest message is `start`: a script of 64 KiB (384 Ki characters with every character escaped to six), args
 * JSON text of 64 KiB (128 Ki escaped, since JSON text escapes only quotes, backslashes and whitespace), the cap
 * messages and the roster (about 90 characters per agent, so 10,000 agents fit in 0.9 Mi). A `deliver` carries an
 * outcome of at most 16 KiB (96 Ki escaped). The host writes these messages itself, so they carry no byte, value or
 * depth cap; the child's reader checks characters and pages.
 */
export const ORCHESTRATION_IPC_TO_CHILD_CAPS: OrchestrationPageCaps = Object.freeze({
  maxMessageChars: 4 * 1024 * 1024,
  maxPages: 128
});

export type OrchestrationIpcViolation =
  | "line_too_long" | "not_json" | "not_a_page" | "unknown_field" | "interleaved" | "unknown_message"
  | "finished_message" | "seq_gap" | "seq_repeat" | "page_too_large" | "over_chars" | "over_bytes" | "over_pages"
  | "message_too_complex" | "message_not_json" | "reader_failed";

/** A framing violation on the orchestration channel. The host kills the child on any of them. */
export class OrchestrationIpcError extends Error {
  constructor(readonly violation: OrchestrationIpcViolation, message: string) {
    super(message);
    this.name = "OrchestrationIpcError";
  }
}

/** Reassembles paged messages from one direction of the channel. */
export interface OrchestrationPageReader {
  /**
   * Takes one line (without its newline). Returns the parsed message when the line was its last page, else
   * undefined.
   * @throws OrchestrationIpcError on any framing violation, and on every push after one.
   */
  push(line: string): { readonly complete: unknown } | undefined;
}

const PAGE_KEYS = ["op", "id", "seq", "last", "data"] as const;

/** Where the structure scan of one message is up to; it carries across pages. */
interface StructureScan {
  inString: boolean;
  escaped: boolean;
  depth: number;
  values: number;
}

const QUOTE = 0x22, OPEN_BRACKET = 0x5b, OPEN_BRACE = 0x7b, CLOSE_BRACKET = 0x5d, CLOSE_BRACE = 0x7d;
/** The rest of a string's body: characters other than a quote or a backslash, and escapes. */
const STRING_BODY = /(?:[^"\\]+|\\[\s\S])*/uy;
/** The next quote, bracket, brace or comma outside strings. */
const OUTSIDE_STRING = /["[\]{},]/gu;

/**
 * Scans `data` from `scan`'s state and advances it. Returns "values" or "depth" as soon as a cap is passed, else
 * undefined. For text that is not JSON the counts are those of the prefix JSON.parse reads before it fails.
 */
function scanStructure(scan: StructureScan, data: string, maxValues: number, maxDepth: number): "values" | "depth" | undefined {
  let { inString, depth, values } = scan;
  let escaped = scan.escaped;
  let index = 0;
  if (escaped && data.length > 0) {
    escaped = false;
    index = 1;
  }
  let over: "values" | "depth" | undefined;
  while (index < data.length) {
    if (inString) {
      STRING_BODY.lastIndex = index;
      STRING_BODY.exec(data);
      index = STRING_BODY.lastIndex;
      if (index >= data.length) break;
      // A quote ends the string; a backslash here is the page's last character, its escape on the next page.
      if (data.charCodeAt(index) === QUOTE) inString = false;
      else escaped = true;
      index += 1;
      continue;
    }
    OUTSIDE_STRING.lastIndex = index;
    const match = OUTSIDE_STRING.exec(data);
    if (match === null) break;
    const code = data.charCodeAt(match.index);
    index = match.index + 1;
    if (code === QUOTE) {
      inString = true;
    } else if (code === CLOSE_BRACKET || code === CLOSE_BRACE) {
      depth -= 1;
    } else {
      values += 1;
      if (code === OPEN_BRACKET || code === OPEN_BRACE) depth += 1;
      if (depth > maxDepth) { over = "depth"; break; }
      if (values > maxValues) { over = "values"; break; }
    }
  }
  Object.assign(scan, { inString, escaped, depth, values });
  return over;
}

/** Whether `data` requires two-byte storage in V8. */
const twoByte = (data: string): boolean => /[^\u0000-\u00ff]/u.test(data);

/** A reader that enforces `caps` and the strict id and seq order of the framing. */
export function createOrchestrationPageReader(caps: OrchestrationPageCaps): OrchestrationPageReader {
  const maxBytes = caps.maxMessageBytes ?? Number.POSITIVE_INFINITY;
  const maxValues = caps.maxValues ?? Number.POSITIVE_INFINITY;
  const maxDepth = caps.maxDepth ?? Number.POSITIVE_INFINITY;
  const scanned = caps.maxValues !== undefined || caps.maxDepth !== undefined;
  let nextId = 0;
  let open: { readonly id: number; readonly chunks: string[]; chars: number; wide: boolean; readonly scan: StructureScan } | undefined;
  let failure: OrchestrationIpcError | undefined;
  const fail = (violation: OrchestrationIpcViolation, message: string): never => {
    failure = new OrchestrationIpcError(violation, message);
    throw failure;
  };
  const take = (line: string): { readonly complete: unknown } | undefined => {
    if (line.length > ORCHESTRATION_IPC_MAX_LINE_CHARS) fail("line_too_long", `a page line is over ${ORCHESTRATION_IPC_MAX_LINE_CHARS} characters`);
    let page: unknown;
    try {
      page = JSON.parse(line) as unknown;
    } catch {
      return fail("not_json", "a line is not JSON");
    }
    if (page === null || typeof page !== "object" || Array.isArray(page)) return fail("not_a_page", "a line is not a page object");
    const record = page as Record<string, unknown>;
    const keys = Object.keys(record);
    const extra = keys.find((key) => !(PAGE_KEYS as readonly string[]).includes(key));
    if (extra !== undefined) fail("unknown_field", `a page has the unknown field ${JSON.stringify(extra.slice(0, 64))}`);
    if (keys.length !== PAGE_KEYS.length) fail("not_a_page", "a page lacks one of op, id, seq, last and data");
    const { op, id, seq, last, data } = record;
    if (op !== "page") fail("not_a_page", "a line is not a page");
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) return fail("not_a_page", "a page id is not a count");
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return fail("not_a_page", "a page seq is not a count");
    if (typeof last !== "boolean") return fail("not_a_page", "a page has no boolean last");
    if (typeof data !== "string") return fail("not_a_page", "a page has no string data");
    if (open !== undefined && id !== open.id) fail("interleaved", `page of message ${id} inside message ${open.id}`);
    if (open === undefined && id < nextId) fail("finished_message", `page of finished message ${id}`);
    if (open === undefined && id > nextId) fail("unknown_message", `page of unknown message ${id}; the next message is ${nextId}`);
    const expected = open === undefined ? 0 : open.chunks.length;
    if (seq < expected) fail("seq_repeat", `page ${seq} of message ${id} repeats; the next page is ${expected}`);
    if (seq > expected) fail("seq_gap", `page ${seq} of message ${id} skips page ${expected}`);
    if (data.length > ORCHESTRATION_IPC_PAGE_CHARS) fail("page_too_large", `a page carries over ${ORCHESTRATION_IPC_PAGE_CHARS} characters`);
    const current = open ?? { id, chunks: [], chars: 0, wide: false, scan: { inString: false, escaped: false, depth: 0, values: 0 } };
    if (current.chunks.length + 1 > caps.maxPages) fail("over_pages", `message ${id} is over ${caps.maxPages} pages`);
    const chars = current.chars + data.length;
    if (chars > caps.maxMessageChars) fail("over_chars", `message ${id} is over ${caps.maxMessageChars} characters`);
    const wide = current.wide || (maxBytes !== Number.POSITIVE_INFINITY && twoByte(data));
    if (chars * (wide ? 2 : 1) > maxBytes) fail("over_bytes", `message ${id} is over ${maxBytes} bytes`);
    if (scanned) {
      const over = scanStructure(current.scan, data, maxValues, maxDepth);
      if (over === "values") fail("message_too_complex", `message ${id} has over ${maxValues} values`);
      if (over === "depth") fail("message_too_complex", `message ${id} nests deeper than ${maxDepth} levels`);
    }
    current.chunks.push(data);
    current.chars = chars;
    current.wide = wide;
    if (!last) {
      open = current;
      return undefined;
    }
    open = undefined;
    nextId += 1;
    const text = current.chunks.join("");
    try {
      return { complete: JSON.parse(text) as unknown };
    } catch {
      return fail("message_not_json", `message ${id} is not JSON`);
    }
  };
  return {
    push(line) {
      if (failure !== undefined) throw new OrchestrationIpcError("reader_failed", `the channel failed earlier: ${failure.message}`);
      return take(line);
    }
  };
}

/**
 * The page lines (each without its newline) that carry message `id` with JSON text `text`. An empty text is one
 * empty last page.
 */
export function orchestrationPageLines(id: number, text: string): string[] {
  if (!Number.isSafeInteger(id) || id < 0) throw new RangeError("a message id is a non-negative safe integer");
  const lines: string[] = [];
  let offset = 0;
  let seq = 0;
  do {
    const data = text.slice(offset, offset + ORCHESTRATION_IPC_PAGE_CHARS);
    offset += data.length;
    lines.push(`{"op":"page","id":${id},"seq":${seq},"last":${offset >= text.length ? "true" : "false"},"data":${JSON.stringify(data)}}`);
    seq += 1;
  } while (offset < text.length);
  return lines;
}

/** Numbers outgoing messages from 0 and pages each one. */
export interface OrchestrationPageWriter {
  /** The page lines (each without its newline) of the next message, JSON text `text`. */
  lines(text: string): string[];
}

/** A writer whose message ids start at 0. */
export function createOrchestrationPageWriter(): OrchestrationPageWriter {
  let nextId = 0;
  return {
    lines(text) {
      const lines = orchestrationPageLines(nextId, text);
      nextId += 1;
      return lines;
    }
  };
}
