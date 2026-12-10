import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { types } from "node:util";

const capturedDescriptor = Object.getOwnPropertyDescriptor;
const capturedHasOwn = Object.hasOwn;
const capturedIsProxy = types.isProxy;

const STRING_SLICE_UNITS = 4096;
const CHUNK_BYTES = 64 * 1024;

function* stringTokens(value: string): Generator<string> {
  yield '"';
  for (let offset = 0; offset < value.length;) {
    // Native escaping is bounded even for long all-history inputs. A valid surrogate pair is never split across slices
    // (a slice may be one unit longer), so the output is byte-identical to compact JSON.stringify.
    let end = Math.min(offset + STRING_SLICE_UNITS, value.length);
    const last = value.charCodeAt(end - 1), next = value.charCodeAt(end);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end += 1;
    yield JSON.stringify(value.slice(offset, end)).slice(1, -1);
    offset = end;
  }
  yield '"';
}

/** An own data property's value. Report data is plain: an accessor is refused, never run (no report-data hooks). */
function dataField(holder: object, key: PropertyKey): unknown {
  const descriptor = capturedDescriptor(holder, key);
  if (descriptor === undefined) return undefined;
  if (!capturedHasOwn(descriptor, "value")) throw new TypeError("Report contains an accessor property");
  return descriptor.value;
}

/** Check the whole report before any byte is written: plain data only (no accessor, Proxy or cycle). */
function validate(value: unknown, ancestors: Set<object>): void {
  if (value === null || typeof value !== "object") return;
  if (capturedIsProxy(value)) throw new TypeError("Report contains a Proxy");
  if (ancestors.has(value)) throw new TypeError("Report contains a circular reference");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) for (let index = 0; index < value.length; index++) validate(dataField(value, index), ancestors);
    else for (const key of Object.keys(value)) validate(dataField(value, key), ancestors);
  } finally { ancestors.delete(value); }
}

function omitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

/** Walk plain report data, not arbitrary objects with custom toJSON methods. */
function* tokens(value: unknown, ancestors: Set<object>): Generator<string> {
  if (value === null) { yield "null"; return; }
  if (typeof value === "string") { yield* stringTokens(value); return; }
  if (typeof value === "number" || typeof value === "boolean") { yield JSON.stringify(value); return; }
  if (typeof value !== "object") throw new TypeError("Report contains a non-JSON value");
  // Every traversal is guarded: a report changed while streaming fails the write rather than running a trap.
  if (capturedIsProxy(value)) throw new TypeError("Report contains a Proxy");
  if (ancestors.has(value)) throw new TypeError("Report contains a circular reference");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      yield "[";
      for (let index = 0; index < value.length; index++) {
        if (index !== 0) yield ",";
        const item = dataField(value, index);
        yield* tokens(omitted(item) ? null : item, ancestors);
      }
      yield "]";
    } else {
      yield "{";
      let separator = "";
      for (const key of Object.keys(value)) {
        const item = dataField(value, key);
        if (omitted(item)) continue;
        yield separator;
        separator = ",";
        yield* stringTokens(key);
        yield ":";
        yield* tokens(item, ancestors);
      }
      yield "}";
    }
  } finally {
    // Shared references occur in reports; only active ancestors are cycles.
    ancestors.delete(value);
  }
}

function* chunks(report: unknown): Generator<Buffer> {
  // Validate inside the source, before the first byte: the pipeline then owns the failure (one rejection, the
  // destination destroyed, no extra unhandled stream error).
  validate(report, new Set());
  let pending = "";
  let bytes = 0;
  for (const token of tokens(report, new Set())) {
    const size = Buffer.byteLength(token);
    // Each escaped string slice is at most 6 * (STRING_SLICE_UNITS + 1) bytes.
    if (bytes + size > CHUNK_BYTES) {
      yield Buffer.from(pending);
      pending = "";
      bytes = 0;
    }
    pending += token;
    bytes += size;
  }
  if (pending) yield Buffer.from(pending);
  yield Buffer.from("\n");
}

/** Package-local plain-JSON report export; ends the destination on completion.
 * Pipeline bounds read-ahead, honors backpressure, and propagates I/O failures.
 * Precondition: the caller owns `report` until this resolves and does not mutate it. The whole report is validated
 * before the first byte. While streaming, an object Proxy or accessor encountered later is refused without running its
 * trap or getter and fails the write, but a prefix may already have reached the destination; a plain data field changed
 * before it is read is exported with its new value.
 */
export async function writeOverheadJson(report: unknown, destination: Writable): Promise<void> {
  await pipeline(Readable.from(chunks(report), { objectMode: false, highWaterMark: CHUNK_BYTES }), destination);
}
