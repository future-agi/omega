/**
 * context-admission.ts
 *
 * Protocol: omega-context-admission/v0
 *
 * The ADMISSION GATE at ingest (DynamicContextLayer Stage 2.5) — decide, per tool
 * result, whether the transcript admits the FULL content or a POINTER (head/tail
 * slice + a stored-output id the model can expand on demand). This is the
 * membership control that stops large one-shot tool output from ever entering
 * the tier whose growth trips compaction.
 *
 * GROUNDING (docs/programs/omega-brain-memory/05-dynamic-context-layer/RESEARCH-ADMISSION-CONTROL.md):
 *   - Denning 1968/2021: thrashing is a MEMBERSHIP/over-commit problem — no
 *     eviction (compaction) cadence stabilizes it; the cure is admission control.
 *   - ARC (Megiddo & Modha 2003): scan-resistance by construction — an item seen
 *     ONCE stays probationary; only a SECOND reference promotes it to the
 *     protected tier. Here: a tool result's key must be referenced twice
 *     (re-run or expanded) before future results of that key are admitted full.
 *   - W-TinyLFU (Einziger 2017): a tiny frequency sketch in FRONT of the cache
 *     gates admission; counters are halved every W admissions (deterministic
 *     O(1) aging — dwell decay, attenuate-never-delete).
 *   - Ericsson & Kintsch 1995 (long-term working memory): the in-window context
 *     need only hold RETRIEVAL CUES; the full structure lives externally and is
 *     recalled on demand.
 *
 * DESIGN INVARIANTS:
 *   - DETERMINISTIC: turn numbers + an insertion counter are the only clocks.
 *     No Date.now()/Math.random(). Ids are "x1","x2",… per instance.
 *   - FAIL-SOFT: never throws. A miss returns ok:false; the onEvent callback is
 *     try/caught; malformed input degrades to verbatim admission.
 *   - BOUNDED: the store is capped by entry count AND total chars (oldest-first
 *     eviction); the frequency table is capped and periodically halved. Nothing
 *     grows without bound.
 *   - NON-DESTRUCTIVE AT THE SEAM: the gate rewrites only the transcript
 *     MESSAGE content. The structured ToolResult consumed by adapters/ledgers
 *     is never touched by this module's callers (see runtime.ts).
 *   - BROWSER-LOCAL PRIORITY: only the browser result protocol gets a safely
 *     parsed, secret-redacted grounding block; every other result follows the
 *     existing admission path.
 *   - ONE CONCERN: admission policy + external store + frequency bookkeeping.
 *     No I/O, no model calls, no coupling to the monitor or the runtime loop.
 */

import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** Protocol id of the context admission gate; each `ContextAdmissionGate` reports it as its `protocol`. */
export const OMEGA_CONTEXT_ADMISSION_PROTOCOL = "omega-context-admission/v0" as const;

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/** Results at/below this many chars are admitted verbatim (never pointered). */
const DEFAULT_ADMIT_FULL_MAX_CHARS = 6_000;
/** Head slice kept in-window on pointer admission. */
const DEFAULT_HEAD_CHARS = 1_600;
/** Tail slice kept in-window on pointer admission. */
const DEFAULT_TAIL_CHARS = 600;
/** Reference count at which a key's results are admitted full (ARC second reference). */
const DEFAULT_PROMOTE_AT_REFS = 2;
/** Even promoted results above this stay pointered (safety ceiling). */
const DEFAULT_PROMOTED_FULL_MAX_CHARS = 24_000;
/** Cap on an expand() return; larger stored bodies come back head+tail sliced. */
const DEFAULT_EXPAND_MAX_CHARS = 32_000;
/** Store bound: max stored entries. */
const DEFAULT_MAX_ENTRIES = 128;
/** Store bound: max total stored chars (~2M chars ≈ 500k tokens of cold storage). */
const DEFAULT_MAX_STORED_CHARS = 8_000_000;
/** Halve all frequency counters every N admissions (TinyLFU aging). */
const DEFAULT_HALVE_EVERY = 64;
/** Bound on distinct keys in the frequency table. */
const DEFAULT_SKETCH_MAX_KEYS = 512;
/** Marker overhead allowance: pointer mode must actually SHRINK the content. */
const MARKER_ALLOWANCE_CHARS = 400;
const BROWSER_TOOL_RESULT_PROTOCOL = "omega-browser-tool-result/v0";
const BROWSER_TABLE_AGGREGATE_PROTOCOL = "omega-browser-table-aggregate/v0";
const BROWSER_DOM_QUERY_PROTOCOL = "omega-browser-dom-query/v0";
const BROWSER_GROUNDING_PROTOCOL = "omega-browser-grounding/v0";
const BROWSER_PREVIEW_TRUNCATION = /\n\[omega truncated \d+ chars\]$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AdmissionMode = "verbatim" | "pointer" | "promoted-full";

export interface AdmissionEvent {
  readonly kind: "admission_pointer" | "admission_promoted" | "admission_expand" | "admission_expand_miss" | "admission_evicted";
  readonly id?: string;
  readonly tool?: string;
  readonly rawChars?: number;
  readonly admittedChars?: number;
  readonly refs?: number;
}

/**
 * Options for `new ContextAdmissionGate(options)`. The gate decides, for each tool result, whether the
 * transcript gets the full text or a short head-and-tail excerpt with an id the model can expand.
 * Values below each field's floor are raised to it.
 */
export interface ContextAdmissionGateOptions {
  /**
   * Results up to this many characters always enter the transcript in full.
   *
   * @default 6000
   */
  readonly admitFullMaxChars?: number;
  /**
   * How many characters from the start of a long result the excerpt keeps (at least 100).
   *
   * @default 1600
   */
  readonly headChars?: number;
  /**
   * How many characters from the end of a long result the excerpt keeps.
   *
   * @default 600
   */
  readonly tailChars?: number;
  /**
   * How many times a result's key must be referenced (run again or expanded) before later results
   * for that key enter in full (at least 1).
   *
   * @default 2
   */
  readonly promoteAtRefs?: number;
  /**
   * The largest result that may enter in full once its key is promoted; longer ones still get an
   * excerpt. Never lower than `admitFullMaxChars`.
   *
   * @default 24000
   */
  readonly promotedFullMaxChars?: number;
  /**
   * The most characters one expand returns; a longer stored result comes back as a head-and-tail
   * slice (at least 1000).
   *
   * @default 32000
   */
  readonly expandMaxChars?: number;
  /**
   * The most full results the gate stores for expansion; the oldest are dropped first.
   *
   * @default 128
   */
  readonly maxEntries?: number;
  /**
   * The most characters the gate stores in total for expansion; the oldest results are dropped first
   * (at least 10000).
   *
   * @default 8000000
   */
  readonly maxStoredChars?: number;
  /**
   * Every this many admissions, all reference counts are halved, so old references count for less.
   *
   * @default 64
   */
  readonly halveEvery?: number;
  /**
   * The most distinct result keys whose reference counts are tracked (at least 16).
   *
   * @default 512
   */
  readonly sketchMaxKeys?: number;
  /** Called with each admission, promotion, expansion and eviction event. Errors it throws are ignored. */
  readonly onEvent?: (event: AdmissionEvent) => void;
}

/** One tool result for `ContextAdmissionGate.admit`. */
export interface AdmitInput {
  /** The name of the tool that produced the result. */
  readonly tool: string;
  /** Reuse key (tool + normalized args). Defaults to the tool name. */
  readonly key?: string;
  /** The result text to admit. */
  readonly content: string;
  /** The turn number the result was produced on, recorded with a stored result. */
  readonly turn: number;
}

export interface AdmissionDecision {
  readonly mode: AdmissionMode;
  readonly content: string;
  /** Present when the full body was stored (pointer mode). */
  readonly id?: string;
  readonly rawChars: number;
}

export type ExpandResult =
  | { readonly ok: true; readonly content: string; readonly truncated: boolean }
  | { readonly ok: false; readonly error: string };

interface StoreEntry {
  readonly id: string;
  readonly key: string;
  readonly tool: string;
  readonly content: string;
  readonly turn: number;
  /** Original serialized size before browser-only structural projection. */
  readonly rawChars?: number;
  /** Present only for browser-shaped results; always rendered before the residual body. */
  readonly browserGrounding?: string;
}

interface BrowserPresentation {
  /**
   * Core applies no local item/depth cap to this safely parsed, secret-redacted block.
   * The gate rejects it explicitly when the complete presentation cannot fit the
   * configured external store boundary.
   */
  readonly grounding: string;
  /** Browser JSON without duplicated grounding collections or binary screenshot/base64 payload. */
  readonly body: string;
}

interface BrowserResultShape {
  readonly root: UnknownRecord;
  readonly controls?: BrowserCollectionShape;
  readonly tables?: BrowserCollectionShape;
}

interface BrowserAggregateShape {
  readonly root: UnknownRecord;
  readonly sourceGroups: unknown[];
}

interface BrowserDomQueryShape {
  readonly root: UnknownRecord;
  readonly sourceRows: unknown[];
}

interface BrowserGenericShape {
  readonly root: UnknownRecord;
  readonly sourceProtocol: string;
}

interface BrowserDomQueryRowCandidate {
  readonly sourceIndex: number;
  readonly source: UnknownRecord;
  readonly compact: UnknownRecord;
  readonly lossless: boolean;
}

interface BrowserRowQueryCandidate {
  readonly projection: UnknownRecord;
  readonly projectionTruncated: boolean;
}

interface BrowserCollectionShape {
  readonly summary: UnknownRecord;
  readonly sourceItems: unknown[];
}

interface BrowserTableCandidate {
  readonly projection: UnknownRecord;
}

type UnknownRecord = Record<string, unknown>;

interface BrowserRedactionResult {
  readonly value: unknown | undefined;
  readonly redacted: boolean;
}

interface BrowserRedactionFrame {
  readonly source: object;
  readonly target: UnknownRecord | unknown[];
  readonly array: boolean;
  readonly binaryDescriptor: boolean;
  readonly keys: readonly string[];
  index: number;
}

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function browserEncodedPayloadKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (normalized.includes("metadata")) return false;
  if (normalized === "b64" ||
      normalized.startsWith("b64") ||
      normalized.endsWith("b64") ||
      normalized.startsWith("base64") ||
      normalized.endsWith("base64")) return true;
  const encodedPrefix = ["encoded", "binary", "blob", "buffer"]
    .some((prefix) => normalized.startsWith(prefix));
  const payloadSuffix = ["data", "bytes", "payload", "body", "content", "value", "blob", "buffer", "array", "stream"]
    .some((suffix) => normalized.endsWith(suffix));
  return (encodedPrefix && payloadSuffix) ||
    normalized === "bytearray" ||
    normalized === "uint8array" ||
    normalized === "rawbytes";
}

function browserBinaryPayloadKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return browserEncodedPayloadKey(key) ||
    normalized === "screenshot" ||
    normalized === "base64" ||
    normalized.endsWith("base64") ||
    normalized === "binary" ||
    normalized.endsWith("binary") ||
    normalized === "binarypayload" ||
    normalized.endsWith("binarypayload") ||
    normalized === "binarydata" ||
    normalized.endsWith("binarydata") ||
    normalized === "blob" ||
    normalized.endsWith("blob") ||
    normalized === "buffer" ||
    normalized.endsWith("buffer") ||
    normalized === "datauri" ||
    normalized.endsWith("datauri") ||
    normalized === "dataurl" ||
    normalized.endsWith("dataurl") ||
    normalized === "imagedata" ||
    normalized.endsWith("imagedata") ||
    normalized === "screenshotdata" ||
    normalized.endsWith("screenshotdata");
}

function browserBinaryDescriptorToken(value: string): boolean {
  const normalized = (value.split(";", 1)[0] ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const typedArray = [
    "int8array", "uint8array", "uint8clampedarray", "int16array", "uint16array",
    "int32array", "uint32array", "float32array", "float64array", "bigint64array",
    "biguint64array",
  ].some((kind) => normalized.endsWith(kind));
  return normalized === "b64" ||
    normalized.startsWith("base64") ||
    normalized.endsWith("base64") ||
    normalized === "binary" ||
    normalized.endsWith("binary") ||
    normalized === "buffer" ||
    normalized.endsWith("buffer") ||
    normalized === "blob" ||
    normalized.endsWith("blob") ||
    normalized === "bytes" ||
    normalized === "bytearray" ||
    normalized.endsWith("bytearray") ||
    normalized === "octets" ||
    normalized === "datauri" ||
    normalized === "dataurl" ||
    normalized === "octetstream" ||
    normalized.endsWith("octetstream") ||
    normalized === "applicationpdf" ||
    normalized.endsWith("applicationpdf") ||
    normalized === "dataview" ||
    normalized.endsWith("buffersource") ||
    typedArray ||
    normalized.startsWith("image");
}

function browserBinaryDescriptorFieldKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const terminal = key.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean).at(-1) ?? "";
  const descriptorKeys = [
    "type", "datatype", "valuetype", "kind", "format", "dataformat", "contentformat",
    "encoding", "contentencoding", "transferencoding", "contenttransferencoding",
    "mime", "mimetype", "mediatype", "contenttype", "codec", "representation",
  ];
  return descriptorKeys.includes(normalized) || descriptorKeys.includes(terminal);
}

function browserBinaryDescriptorPayloadKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (normalized === "meta" || normalized.includes("metadata")) return false;
  return [
    "data", "content", "contents", "bytes", "bytearray", "octet", "octets",
    "octetarray", "stream", "streams", "value", "values", "payload", "body",
    "raw", "part", "parts",
  ].some((kind) => normalized === kind || normalized.endsWith(kind));
}

/** Recognize explicit binary encodings without discarding their safe metadata. */
function browserBinaryPayloadDescriptor(value: UnknownRecord): boolean {
  for (const [key, descriptor] of Object.entries(value)) {
    if (browserBinaryDescriptorFieldKey(key) &&
        typeof descriptor === "string" &&
        browserBinaryDescriptorToken(descriptor)) return true;
  }
  return false;
}

function browserSensitivePayloadKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized === "password" ||
    normalized.startsWith("password") ||
    normalized.endsWith("password") ||
    normalized === "passwd" ||
    normalized.startsWith("passwd") ||
    normalized.endsWith("passwd") ||
    normalized === "passphrase" ||
    normalized.startsWith("passphrase") ||
    normalized.endsWith("passphrase") ||
    normalized === "secret" ||
    normalized.startsWith("secret") ||
    normalized.endsWith("secret") ||
    normalized === "token" ||
    normalized.startsWith("token") ||
    normalized.endsWith("token") ||
    normalized === "apikey" ||
    normalized.startsWith("apikey") ||
    normalized.endsWith("apikey") ||
    normalized === "privatekey" ||
    normalized.startsWith("privatekey") ||
    normalized.endsWith("privatekey") ||
    normalized === "cookie" ||
    normalized === "cookies" ||
    normalized.startsWith("cookie") ||
    normalized === "authorization" ||
    normalized.startsWith("authorization") ||
    normalized.endsWith("authorization") ||
    normalized === "auth" ||
    (normalized.startsWith("auth") && !normalized.startsWith("author")) ||
    normalized.endsWith("auth") ||
    normalized === "credential" ||
    normalized === "credentials" ||
    normalized.startsWith("credential") ||
    normalized.endsWith("credential") ||
    normalized.endsWith("credentials") ||
    normalized === "session" ||
    normalized.startsWith("session") ||
    normalized.endsWith("session") ||
    normalized === "csrf" ||
    normalized.startsWith("csrf") ||
    normalized.endsWith("csrf") ||
    normalized === "nonce" ||
    normalized.startsWith("nonce") ||
    normalized.endsWith("nonce");
}

function browserExcessPayloadKey(key: string): boolean {
  return browserBinaryPayloadKey(key) || browserSensitivePayloadKey(key);
}

function browserDescriptorFieldKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if ([
    "name", "label", "title", "dataindex", "fieldid", "field", "key", "header",
    "column", "property", "attribute", "accessor", "descriptor", "definition",
  ].includes(normalized)) return true;
  return ["field", "header", "column", "property", "attribute", "accessor", "descriptor"]
    .some((kind) => normalized.endsWith(kind) ||
      ["name", "key", "id", "index", "label", "title"].some((suffix) => normalized.endsWith(`${kind}${suffix}`)));
}

function browserFieldDescriptorIsSensitive(value: unknown): boolean {
  const pending: Array<{ readonly value: unknown; readonly descriptorContext: boolean }> = [{
    value,
    descriptorContext: typeof value === "string" || Array.isArray(value),
  }];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const { value: current, descriptorContext } = pending.pop()!;
    if (typeof current === "string") {
      if (descriptorContext && browserExcessPayloadKey(current)) return true;
      continue;
    }
    if (Array.isArray(current)) {
      if (visited.has(current)) continue;
      visited.add(current);
      for (const item of current) pending.push({ value: item, descriptorContext });
      continue;
    }
    const source = asRecord(current);
    if (source === undefined || visited.has(source)) continue;
    visited.add(source);
    for (const [key, field] of Object.entries(source)) {
      const fieldContext = descriptorContext || browserDescriptorFieldKey(key);
      if (typeof field === "string") {
        if (fieldContext && browserExcessPayloadKey(field)) return true;
      } else if (field !== null && typeof field === "object") {
        pending.push({ value: field, descriptorContext: fieldContext });
      }
    }
  }
  return false;
}

/**
 * Redact browser-shaped JSON before it is serialized into context. Arrays retain
 * their positions, object members named like credentials or binary payloads are
 * removed at every depth, and cycles fail closed. The explicit stack avoids a
 * call-stack limit while leaving size ownership to the provider/context manager.
 */
function redactBrowserValueWithReport(value: unknown): BrowserRedactionResult {
  const primitive = (candidate: unknown): { readonly handled: boolean; readonly value?: unknown } => {
    if (candidate === null || typeof candidate === "boolean" || typeof candidate === "string") {
      return { handled: true, value: candidate };
    }
    if (typeof candidate === "number") {
      return Number.isFinite(candidate) ? { handled: true, value: candidate } : { handled: true };
    }
    return { handled: candidate === undefined || typeof candidate !== "object" };
  };
  const rootPrimitive = primitive(value);
  if (rootPrimitive.handled) {
    return { value: rootPrimitive.value, redacted: rootPrimitive.value === undefined && value !== undefined };
  }
  if (value === null || typeof value !== "object") return { value: undefined, redacted: true };

  try {
    const root = Array.isArray(value) ? new Array(value.length) : Object.create(null) as UnknownRecord;
    const frameFor = (source: object, target: UnknownRecord | unknown[]): BrowserRedactionFrame => {
      const array = Array.isArray(source);
      return {
        source,
        target,
        array,
        binaryDescriptor: !array && browserBinaryPayloadDescriptor(source as UnknownRecord),
        keys: array
          ? Array.from({ length: source.length }, (_, index) => String(index))
          : Object.keys(source),
        index: 0,
      };
    };
    const ancestors = new WeakSet<object>();
    ancestors.add(value);
    const pending: BrowserRedactionFrame[] = [frameFor(value, root)];
    let redacted = false;
    const assign = (frame: BrowserRedactionFrame, key: string, next: unknown | undefined): void => {
      if (frame.array) {
        (frame.target as unknown[])[Number(key)] = next ?? null;
      } else if (next !== undefined) {
        (frame.target as UnknownRecord)[key] = next;
      }
    };

    while (pending.length > 0) {
      const frame = pending[pending.length - 1]!;
      if (frame.index >= frame.keys.length) {
        ancestors.delete(frame.source);
        pending.pop();
        continue;
      }
      const key = frame.keys[frame.index++]!;
      if (!frame.array && (browserExcessPayloadKey(key) ||
          (frame.binaryDescriptor && browserBinaryDescriptorPayloadKey(key)))) {
        redacted = true;
        continue;
      }
      const item = frame.array
        ? (frame.source as unknown[])[Number(key)]
        : (frame.source as UnknownRecord)[key];
      const itemPrimitive = primitive(item);
      if (itemPrimitive.handled) {
        if (itemPrimitive.value === undefined && item !== undefined) redacted = true;
        assign(frame, key, itemPrimitive.value);
        continue;
      }
      if (item === null || typeof item !== "object" || ancestors.has(item)) {
        redacted = true;
        assign(frame, key, undefined);
        continue;
      }
      const target = Array.isArray(item) ? new Array(item.length) : Object.create(null) as UnknownRecord;
      assign(frame, key, target);
      ancestors.add(item);
      pending.push(frameFor(item, target));
    }
    return { value: root, redacted };
  } catch {
    return { value: undefined, redacted: true };
  }
}

function redactBrowserValue(value: unknown): unknown | undefined {
  return redactBrowserValueWithReport(value).value;
}

function redactedBrowserRecord(value: unknown): UnknownRecord | undefined {
  return asRecord(redactBrowserValue(value));
}

type BrowserJsonToken =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "text"; readonly value: string };

/** Serialize the sanitizer's JSON-only output without reintroducing a recursive stack limit. */
function browserJsonStringify(value: unknown): string {
  const output: string[] = [];
  const pending: BrowserJsonToken[] = [{ kind: "value", value }];
  while (pending.length > 0) {
    const token = pending.pop()!;
    if (token.kind === "text") {
      output.push(token.value);
      continue;
    }
    const current = token.value;
    if (current === null) {
      output.push("null");
    } else if (typeof current === "string") {
      output.push(JSON.stringify(current));
    } else if (typeof current === "number" || typeof current === "boolean") {
      output.push(String(current));
    } else if (Array.isArray(current)) {
      pending.push({ kind: "text", value: "]" });
      for (let index = current.length - 1; index >= 0; index -= 1) {
        if (index < current.length - 1) pending.push({ kind: "text", value: "," });
        pending.push({ kind: "value", value: current[index] ?? null });
      }
      output.push("[");
    } else {
      const source = asRecord(current);
      if (source === undefined) {
        output.push("null");
        continue;
      }
      const keys = Object.keys(source);
      pending.push({ kind: "text", value: "}" });
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index]!;
        if (index < keys.length - 1) pending.push({ kind: "text", value: "," });
        pending.push({ kind: "value", value: source[key] });
        pending.push({ kind: "text", value: ":" });
        pending.push({ kind: "text", value: JSON.stringify(key) });
      }
      output.push("{");
    }
  }
  return output.join("");
}

function browserJson(value: unknown): string {
  try {
    return browserJsonStringify(redactBrowserValue(value) ?? Object.create(null));
  } catch {
    return "{}";
  }
}

function browserResidual(root: UnknownRecord, projectedKeys: ReadonlySet<string>): UnknownRecord {
  const residual = Object.create(null) as UnknownRecord;
  for (const [key, value] of Object.entries(root)) {
    if (projectedKeys.has(key) || browserExcessPayloadKey(key)) continue;
    residual[key] = value;
  }
  return residual;
}

function compactAggregateGroup(value: unknown): UnknownRecord | undefined {
  return redactedBrowserRecord(value);
}

function compactAggregateRowQuery(value: unknown): BrowserRowQueryCandidate | undefined {
  const source = asRecord(value);
  if (source === undefined) return undefined;
  const sanitized = redactBrowserValueWithReport(source);
  const projection = asRecord(sanitized.value);
  if (projection === undefined) return undefined;

  let projectionTruncated = sanitized.redacted;
  const sourceWhere = source["where"];
  if (Array.isArray(sourceWhere)) {
    const where: unknown[] = [];
    for (const item of sourceWhere) {
      if (browserFieldDescriptorIsSensitive(item)) {
        projectionTruncated = true;
        continue;
      }
      const compact = redactBrowserValueWithReport(item);
      projectionTruncated ||= compact.redacted;
      if (compact.value !== undefined) where.push(compact.value);
    }
    projection["where"] = where;
  }

  const sourceSelect = source["select"];
  const sensitiveColumns = new Set<number>();
  if (Array.isArray(sourceSelect)) {
    for (const [index, item] of sourceSelect.entries()) {
      if (browserFieldDescriptorIsSensitive(item)) sensitiveColumns.add(index);
    }
    const compact = redactBrowserValueWithReport(sourceSelect);
    projectionTruncated ||= compact.redacted;
    if (Array.isArray(compact.value)) projection["select"] = compact.value;
  }

  const sourceRows = source["rows"];
  if (Array.isArray(sourceRows)) {
    const compact = redactBrowserValueWithReport(sourceRows);
    projectionTruncated ||= compact.redacted;
    if (Array.isArray(compact.value)) {
      projection["rows"] = compact.value.map((row) =>
        Array.isArray(row)
          ? row.map((cell, index) => sensitiveColumns.has(index) ? "[redacted]" : cell)
          : row
      );
    }
    if (sensitiveColumns.size > 0) projectionTruncated = true;
  }
  return { projection, projectionTruncated };
}

function browserRowQueryProjection(candidate: BrowserRowQueryCandidate): UnknownRecord {
  const projection = Object.create(null) as UnknownRecord;
  for (const [key, value] of Object.entries(candidate.projection)) projection[key] = value;
  projection["shownRows"] = Array.isArray(projection["rows"]) ? projection["rows"].length : 0;
  if (candidate.projectionTruncated) projection["admissionTruncated"] = true;
  return projection;
}

function compactBrowserControl(value: unknown): UnknownRecord | undefined {
  return redactedBrowserRecord(value);
}

function compactBrowserTable(value: unknown): BrowserTableCandidate | undefined {
  const source = asRecord(value);
  const sourceHeaders = source?.["headers"];
  const sourceRows = source?.["rows"];
  if (source === undefined) return undefined;
  const projection = redactedBrowserRecord(source);
  if (projection === undefined) return undefined;
  if (!Array.isArray(sourceHeaders) || !Array.isArray(sourceRows)) return { projection };

  const compactRows = (rows: readonly unknown[]): unknown[] => {
    const compact = redactBrowserValue(rows);
    return Array.isArray(compact) ? compact : [];
  };
  const headers = compactRows(sourceHeaders);
  const sensitiveColumns = new Set<number>();
  for (const headerRow of headers) {
    if (!Array.isArray(headerRow)) continue;
    for (const [index, header] of headerRow.entries()) {
      if (browserFieldDescriptorIsSensitive(header)) sensitiveColumns.add(index);
    }
  }
  const rows = compactRows(sourceRows).map((row) =>
    Array.isArray(row)
      ? row.map((cell, index) => sensitiveColumns.has(index) ? "[redacted]" : cell)
      : row
  );
  let sourceColumnCount = 0;
  for (const row of sourceHeaders) {
    if (Array.isArray(row)) sourceColumnCount = Math.max(sourceColumnCount, row.length);
  }
  for (const row of sourceRows) {
    if (Array.isArray(row)) sourceColumnCount = Math.max(sourceColumnCount, row.length);
  }
  const totalHeaderRows = Math.max(nonNegativeInteger(source["totalHeaderRows"]) ?? sourceHeaders.length, sourceHeaders.length);
  const totalRows = Math.max(nonNegativeInteger(source["totalRows"]) ?? sourceRows.length, sourceRows.length);
  const totalColumns = Math.max(nonNegativeInteger(source["totalColumns"]) ?? sourceColumnCount, sourceColumnCount);
  projection["headers"] = headers;
  projection["rows"] = rows;
  projection["totalHeaderRows"] = totalHeaderRows;
  projection["totalRows"] = totalRows;
  projection["totalColumns"] = totalColumns;
  projection["headersTruncated"] = source["headersTruncated"] === true || totalHeaderRows > headers.length;
  projection["rowsTruncated"] = source["rowsTruncated"] === true || totalRows > rows.length;
  projection["columnsTruncated"] = source["columnsTruncated"] === true;
  projection["cellTextTruncated"] = source["cellTextTruncated"] === true;
  return { projection };
}

function browserTableProjection(candidate: BrowserTableCandidate): UnknownRecord {
  return candidate.projection;
}

function browserPreviewMetadata(root: UnknownRecord, evidence: UnknownRecord | undefined): UnknownRecord | undefined {
  const previews: UnknownRecord = {};
  for (const [field, evidenceField, outputField] of [
    ["textPreview", "textBytes", "text"],
    ["htmlPreview", "htmlBytes", "html"]
  ] as const) {
    const preview = root[field];
    if (typeof preview !== "string") continue;
    const sourceBytes = nonNegativeInteger(evidence?.[evidenceField]);
    previews[outputField] = {
      chars: preview.length,
      ...(sourceBytes !== undefined ? { sourceBytes } : {}),
      truncated: BROWSER_PREVIEW_TRUNCATION.test(preview)
    };
  }
  return Object.keys(previews).length > 0 ? previews : undefined;
}

function browserProgressGuard(root: UnknownRecord): UnknownRecord | undefined {
  const source = asRecord(root["progressGuard"]);
  if (source?.["status"] !== "repeated-semantic-state") return undefined;
  const protocol = nonEmptyString(source["protocol"]);
  const message = nonEmptyString(source["message"]);
  const requiredStrategyChange = nonEmptyString(source["requiredStrategyChange"]);
  const recentWindow = nonNegativeInteger(source["recentWindow"]);
  return {
    status: "repeated-semantic-state",
    ...(protocol !== undefined ? { protocol } : {}),
    ...(recentWindow !== undefined ? { recentWindow } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(requiredStrategyChange !== undefined ? { requiredStrategyChange } : {})
  };
}

function parseBrowserResult(content: string): BrowserResultShape | undefined {
  if (!content.includes(BROWSER_TOOL_RESULT_PROTOCOL)) return undefined;
  try {
    const root = asRecord(JSON.parse(content));
    if (root?.["protocol"] !== BROWSER_TOOL_RESULT_PROTOCOL) return undefined;
    const collection = (value: unknown): BrowserCollectionShape | undefined => {
      const summary = asRecord(value);
      const sourceItems = summary?.["items"];
      return summary !== undefined && Array.isArray(sourceItems) ? { summary, sourceItems } : undefined;
    };
    const controls = collection(root["interactiveControls"]);
    const tables = collection(root["visibleTables"]);
    return {
      root,
      ...(controls !== undefined ? { controls } : {}),
      ...(tables !== undefined ? { tables } : {})
    };
  } catch {
    return undefined;
  }
}

function parseBrowserAggregate(content: string): BrowserAggregateShape | undefined {
  if (!content.includes(BROWSER_TABLE_AGGREGATE_PROTOCOL)) return undefined;
  try {
    const root = asRecord(JSON.parse(content));
    return root?.["protocol"] === BROWSER_TABLE_AGGREGATE_PROTOCOL
      ? { root, sourceGroups: Array.isArray(root["groups"]) ? root["groups"] : [] }
      : undefined;
  } catch {
    return undefined;
  }
}

function parseBrowserDomQuery(content: string): BrowserDomQueryShape | undefined {
  if (!content.includes(BROWSER_DOM_QUERY_PROTOCOL)) return undefined;
  try {
    const root = asRecord(JSON.parse(content));
    return root?.["protocol"] === BROWSER_DOM_QUERY_PROTOCOL
      ? { root, sourceRows: Array.isArray(root["rows"]) ? root["rows"] : [] }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Every `omega-browser-*` JSON protocol receives structural redaction, including future provider outputs. */
function parseGenericBrowserProtocol(content: string): BrowserGenericShape | undefined {
  if (!content.includes("omega-browser-")) return undefined;
  try {
    const root = asRecord(JSON.parse(content));
    const sourceProtocol = nonEmptyString(root?.["protocol"]);
    return sourceProtocol?.startsWith("omega-browser-") === true
      ? { root: root!, sourceProtocol }
      : undefined;
  } catch {
    return undefined;
  }
}

/** True only for browser text descriptors that the gate can safely prioritize alongside media parts. */
export function isBrowserGroundingCandidate(content: string): boolean {
  return parseBrowserResult(content) !== undefined ||
    parseBrowserAggregate(content) !== undefined ||
    parseBrowserDomQuery(content) !== undefined ||
    parseGenericBrowserProtocol(content) !== undefined;
}

/**
 * Recognize the provider's browser result protocol and project actionable DOM controls plus
 * visible table/grid rows into a front-loaded block. The projection has no local item/depth cap;
 * ContextAdmissionGate later checks the complete sanitized presentation against its configured
 * store boundary. The residual body keeps text/HTML exactly once and drops only fields represented
 * by the block or binary screenshot/base64 payloads.
 */
function browserToolPresentation(content: string): BrowserPresentation | undefined {
  const parsed = parseBrowserResult(content);
  if (parsed === undefined) return undefined;
  const { root } = parsed;

  try {
    const controlSourceItems = parsed.controls?.sourceItems ?? [];
    const controlCandidates = controlSourceItems
      .map((item, index) => ({ control: compactBrowserControl(item), index }))
      .filter((item): item is { control: UnknownRecord; index: number } => item.control !== undefined)
      .sort((a, b) => {
        const priority = (control: UnknownRecord): number =>
          control["visible"] === true ? (control["disabled"] === true ? 1 : 0) : 2;
        return priority(a.control) - priority(b.control) || a.index - b.index;
      });
    const controlTotal = Math.max(
      nonNegativeInteger(parsed.controls?.summary["total"]) ?? controlSourceItems.length,
      controlSourceItems.length
    );
    const controlsSourceTruncated = parsed.controls?.summary["truncated"] === true ||
      controlTotal > controlSourceItems.length;

    const tableSourceItems = parsed.tables?.sourceItems ?? [];
    const tableCandidates = tableSourceItems
      .map((item, index) => ({ table: compactBrowserTable(item), index }))
      .filter((item): item is { table: BrowserTableCandidate; index: number } => item.table !== undefined);
    const tableTotal = Math.max(
      nonNegativeInteger(parsed.tables?.summary["total"]) ?? tableSourceItems.length,
      tableSourceItems.length
    );
    const tablesSourceTruncated = parsed.tables?.summary["truncated"] === true ||
      tableTotal > tableSourceItems.length;
    const evidence = asRecord(root["evidence"]);
    const page: UnknownRecord = {};
    const url = nonEmptyString(root["url"]);
    const title = nonEmptyString(root["title"]);
    if (url !== undefined) page["url"] = url;
    if (title !== undefined) page["title"] = title;
    const action = nonEmptyString(root["action"]);
    const previews = browserPreviewMetadata(root, evidence);
    const progressGuard = browserProgressGuard(root);

    const controlsPayload = (items: readonly UnknownRecord[]): UnknownRecord => ({
      items,
      shown: items.length,
      returned: controlSourceItems.length,
      total: controlTotal,
      truncated: controlsSourceTruncated ||
        items.length < controlCandidates.length ||
        controlCandidates.length < controlSourceItems.length
    });
    const tablesPayload = (items: readonly UnknownRecord[]): UnknownRecord => ({
      items,
      shown: items.length,
      returned: tableSourceItems.length,
      total: tableTotal,
      truncated: tablesSourceTruncated ||
        items.length < tableCandidates.length ||
        tableCandidates.length < tableSourceItems.length
    });
    const render = (controlItems: readonly UnknownRecord[], tableItems: readonly UnknownRecord[]): string => {
      const payload: UnknownRecord = {
        protocol: BROWSER_GROUNDING_PROTOCOL,
        ...(action !== undefined ? { action } : {}),
        ...(Object.keys(page).length > 0 ? { page } : {}),
        ...(parsed.controls !== undefined ? { controls: controlsPayload(controlItems) } : {}),
        ...(parsed.tables !== undefined ? { tables: tablesPayload(tableItems) } : {}),
        ...(progressGuard !== undefined ? { progressGuard } : {}),
        ...(previews !== undefined ? { previews } : {})
      };
      return `[BROWSER GROUNDING]\n${browserJson(payload)}\n[/BROWSER GROUNDING]`;
    };

    const acceptedControls = controlCandidates.map((candidate) => candidate.control);
    const acceptedTables = tableCandidates.map((candidate) => browserTableProjection(candidate.table));
    const grounding = render(acceptedControls, acceptedTables);

    const residual = browserResidual(root, new Set([
      "interactiveControls",
      "visibleTables",
      ...(progressGuard !== undefined ? ["progressGuard"] : [])
    ]));
    const projectedControlIndexes = new Set(controlCandidates.map((candidate) => candidate.index));
    const unprojectedControls = controlSourceItems.flatMap((item, index) =>
      projectedControlIndexes.has(index) ? [] : [item]
    );
    if (unprojectedControls.length > 0) {
      residual["browserControlContinuation"] = {
        note: "Controls not represented by the structural browser projection.",
        items: unprojectedControls,
        returned: controlSourceItems.length,
        total: controlTotal,
        sourceTruncated: controlsSourceTruncated,
      };
    }
    const projectedTableIndexes = new Set(tableCandidates.map((candidate) => candidate.index));
    const unprojectedTables = tableSourceItems.flatMap((item, index) =>
      projectedTableIndexes.has(index) ? [] : [{ tableIndex: index, table: item }]
    );
    if (unprojectedTables.length > 0) {
      residual["browserTableContinuation"] = {
        note: "Tables not represented by the structural browser projection.",
        items: unprojectedTables,
      };
    }
    return { grounding, body: browserJson(residual) };
  } catch {
    return undefined;
  }
}

function compactAggregateIdentity(value: unknown): UnknownRecord | undefined {
  return redactedBrowserRecord(value);
}

function compactAggregateColumn(value: unknown): UnknownRecord | undefined {
  return redactedBrowserRecord(value);
}

function browserAggregatePresentation(content: string): BrowserPresentation | undefined {
  const parsed = parseBrowserAggregate(content);
  if (parsed === undefined) return undefined;

  try {
    const { root, sourceGroups } = parsed;
    const groupCandidates = sourceGroups.flatMap((value, index) => {
      const group = compactAggregateGroup(value);
      return group === undefined ? [] : [{ group, index }];
    });
    const warnings = Array.isArray(root["warnings"])
      ? root["warnings"].flatMap((value) => {
          const warning = nonEmptyString(value);
          return warning === undefined ? [] : [warning];
        })
      : [];
    const sourceGroupsTruncated = warnings.some((warning) => /aggregate groups are returned/iu.test(warning));
    const page: UnknownRecord = {};
    const url = nonEmptyString(root["url"]);
    const title = nonEmptyString(root["title"]);
    if (url !== undefined) page["url"] = url;
    if (title !== undefined) page["title"] = title;
    const columns = Array.isArray(root["columns"])
      ? redactBrowserValue(root["columns"])
      : undefined;
    const groupIdentity = compactAggregateIdentity(root["groupIdentity"]);
    const groupByColumn = compactAggregateColumn(root["groupByColumn"]);
    const valueColumn = compactAggregateColumn(root["valueColumn"]);
    const operation = root["operation"] === "count" ? "count" : root["operation"] === "sum" ? "sum" : undefined;
    const pageScope = redactedBrowserRecord(root["pageScope"]);
    const rowQuery = compactAggregateRowQuery(root["rowQuery"]);
    const tableLabel = nonEmptyString(root["tableLabel"]);

    const groupsPayload = (items: readonly UnknownRecord[]): UnknownRecord => ({
      items,
      shown: items.length,
      returned: sourceGroups.length,
      truncated: sourceGroupsTruncated || items.length < groupCandidates.length || groupCandidates.length < sourceGroups.length
    });
    const payload = (items: readonly UnknownRecord[]): UnknownRecord => ({
      protocol: BROWSER_GROUNDING_PROTOCOL,
      sourceProtocol: BROWSER_TABLE_AGGREGATE_PROTOCOL,
      ...(Object.keys(page).length > 0 ? { page } : {}),
      ...(tableLabel !== undefined ? { tableLabel } : {}),
      ...(Array.isArray(columns) && columns.length > 0 ? { columns } : {}),
      ...(operation !== undefined ? { operation } : {}),
      ...(groupByColumn !== undefined ? { groupByColumn } : {}),
      ...(valueColumn !== undefined ? { valueColumn } : {}),
      ...(groupIdentity !== undefined ? { groupIdentity } : {}),
      ...(rowQuery !== undefined ? { rowQuery: browserRowQueryProjection(rowQuery) } : {}),
      groups: groupsPayload(items),
      rows: {
        rowsScanned: nonNegativeInteger(root["rowsScanned"]) ?? 0,
        totalRows: nonNegativeInteger(root["totalRows"]) ?? 0,
        ignoredRows: nonNegativeInteger(root["ignoredRows"]) ?? 0,
        skippedRows: nonNegativeInteger(root["skippedRows"]) ?? 0,
        tableComplete: root["tableComplete"] === true
      },
      pages: {
        pagesScanned: nonNegativeInteger(root["pagesScanned"]) ?? 0,
        ...(pageScope !== undefined ? { pageScope } : {})
      },
      complete: root["complete"] === true,
      warnings
    });
    const render = (items: readonly UnknownRecord[]): string =>
      `[BROWSER GROUNDING]\n${browserJson(payload(items))}\n[/BROWSER GROUNDING]`;

    const acceptedItems = groupCandidates.map((candidate) => candidate.group);
    const grounding = render(acceptedItems);

    const projectedKeys = new Set([
      "protocol", "url", "title", "tableLabel", "columns", "operation", "groupByColumn", "valueColumn",
      "groupIdentity", "rowQuery", "groups", "rowsScanned", "totalRows", "ignoredRows", "skippedRows", "tableComplete",
      "pagesScanned", "pageScope", "complete", "warnings"
    ]);
    if (rowQuery === undefined) projectedKeys.delete("rowQuery");
    const residual = browserResidual(root, projectedKeys);
    const acceptedIndexes = new Set(groupCandidates.map((candidate) => candidate.index));
    const unprojectedGroups = sourceGroups.flatMap((group, index) =>
      acceptedIndexes.has(index) ? [] : [{ rank: index, group }]
    );
    if (unprojectedGroups.length > 0) {
      residual["browserAggregateContinuation"] = {
        note: "Aggregate groups not represented by the structural browser projection.",
        items: unprojectedGroups,
        returned: sourceGroups.length,
        sourceTruncated: sourceGroupsTruncated
      };
    }
    if (rowQuery !== undefined && rowQuery.projectionTruncated) {
      residual["browserRowQueryContinuation"] = {
        note: "Row-query values redacted by context admission or truncated by the browser provider.",
        rowQuery: browserRowQueryProjection(rowQuery),
        matchedRows: nonNegativeInteger(rowQuery.projection["matchedRows"]) ?? 0,
        returnedRows: nonNegativeInteger(rowQuery.projection["returnedRows"]) ?? 0,
        sourceTruncated: rowQuery.projection["truncated"] === true,
        complete: rowQuery.projection["complete"] === true,
        projectionTruncated: rowQuery.projectionTruncated,
      };
    }
    return { grounding, body: browserJson(residual) };
  } catch {
    return undefined;
  }
}

function compactBrowserDomQueryRow(value: unknown, sourceIndex: number): BrowserDomQueryRowCandidate | undefined {
  const source = asRecord(value);
  if (source === undefined) return undefined;
  const sanitized = redactBrowserValueWithReport(source);
  const compact = asRecord(sanitized.value);
  if (compact === undefined) return undefined;
  let lossless = !sanitized.redacted;
  for (const key of ["valuesTruncated", "textTruncated", "resultCharsTruncated"] as const) {
    if (source[key] === true) lossless = false;
  }
  const index = nonNegativeInteger(source["index"] ?? source["rootIndex"] ?? source["sourceIndex"])
    ?? sourceIndex;
  const nestedValues = asRecord(source["values"] ?? source["fields"]);
  if (nestedValues === undefined) {
    // Older browser providers return a flat field map. Keep that data intact and
    // retain the established `values` view for consumers of the grounding block.
    const values = redactedBrowserRecord(source);
    if (values !== undefined) compact["values"] = values;
  } else if (!Object.hasOwn(compact, "values")) {
    const values = redactedBrowserRecord(nestedValues);
    if (values !== undefined) compact["values"] = values;
  }
  if (!Object.hasOwn(compact, "index")) compact["index"] = index;
  if (!lossless) compact["admissionValueTruncated"] = true;
  return {
    sourceIndex,
    source: compact,
    compact,
    lossless,
  };
}

function browserDomQueryPresentation(content: string): BrowserPresentation | undefined {
  const parsed = parseBrowserDomQuery(content);
  if (parsed === undefined) return undefined;

  try {
    const { root, sourceRows } = parsed;
    const candidates = sourceRows.flatMap((row, sourceIndex) => {
      const candidate = compactBrowserDomQueryRow(row, sourceIndex);
      return candidate === undefined ? [] : [candidate];
    });
    const metadataList = (value: unknown): unknown[] => Array.isArray(value)
      ? value.flatMap((item) => {
          if (browserFieldDescriptorIsSensitive(item)) return [];
          const compact = redactBrowserValue(item);
          return compact === undefined ? [] : [compact];
        })
      : [];
    const fields = metadataList(root["fields"]);
    const where = metadataList(root["where"]);
    const page: UnknownRecord = {};
    const url = nonEmptyString(root["url"]);
    const title = nonEmptyString(root["title"]);
    if (url !== undefined) page["url"] = url;
    if (title !== undefined) page["title"] = title;
    const selector = nonEmptyString(root["selector"]);
    const warnings = Array.isArray(root["warnings"])
      ? root["warnings"].flatMap((value) => {
          const warning = nonEmptyString(value);
          return warning === undefined ? [] : [warning];
        })
      : [];
    const returnedRows = Math.max(nonNegativeInteger(root["returnedRows"]) ?? sourceRows.length, sourceRows.length);
    const matchedRows = Math.max(nonNegativeInteger(root["matchedRows"]) ?? returnedRows, returnedRows);
    const scan: UnknownRecord = {};
    for (const key of [
      "totalCandidates",
      "visibleCandidates",
      "scannedCandidates",
      "maxRows",
      "resultChars",
      "maxResultChars",
      "valueLimitTruncations",
      "fieldCharTruncations",
      "textTruncations",
    ] as const) {
      const value = nonNegativeInteger(root[key]);
      if (value !== undefined) scan[key] = value;
    }
    for (const key of [
      "rootsTruncated",
      "scanTruncated",
      "rowLimitTruncated",
      "valueLimitTruncated",
      "fieldCharsTruncated",
      "valuesTruncated",
      "textTruncated",
      "resultCharsTruncated",
    ] as const) {
      if (typeof root[key] === "boolean") scan[key] = root[key];
    }

    const rowsPayload = (items: readonly UnknownRecord[], admissionTruncated: boolean): UnknownRecord => ({
      items,
      shown: items.length,
      returned: returnedRows,
      matched: matchedRows,
      sourceTruncated: root["truncated"] === true,
      admissionTruncated,
    });
    const render = (items: readonly UnknownRecord[], admissionTruncated: boolean): string => {
      const payload: UnknownRecord = {
        protocol: BROWSER_GROUNDING_PROTOCOL,
        sourceProtocol: BROWSER_DOM_QUERY_PROTOCOL,
        ...(Object.keys(page).length > 0 ? { page } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(fields.length > 0 ? { fields } : {}),
        ...(where.length > 0 ? { where } : {}),
        ...(Object.keys(scan).length > 0 ? { scan } : {}),
        rows: rowsPayload(items, admissionTruncated),
        complete: root["complete"] === true,
        warnings,
      };
      return `[BROWSER GROUNDING]\n${browserJson(payload)}\n[/BROWSER GROUNDING]`;
    };

    const accepted = new Map(candidates.map((candidate) => [candidate.sourceIndex, candidate] as const));
    const acceptedRows = candidates.map((candidate) => candidate.compact);
    const admissionTruncated = acceptedRows.length < candidates.length || candidates.length < sourceRows.length ||
      candidates.some((candidate) => !candidate.lossless);
    const grounding = render(acceptedRows, admissionTruncated);

    const projectedKeys = new Set([
      "protocol", "providerId", "url", "title", "selector", "fields", "where", "rows",
      "totalCandidates", "visibleCandidates", "scannedCandidates", "matchedRows", "returnedRows",
      "maxRows", "resultChars", "maxResultChars", "valueLimitTruncations", "fieldCharTruncations",
      "textTruncations", "rootsTruncated", "scanTruncated", "rowLimitTruncated", "valueLimitTruncated",
      "fieldCharsTruncated", "valuesTruncated", "textTruncated", "resultCharsTruncated", "truncated",
      "complete", "warnings",
    ]);
    if (!Array.isArray(root["rows"])) projectedKeys.delete("rows");
    const residual = browserResidual(root, projectedKeys);
    const continuation = candidates.filter((candidate) => {
      const acceptedCandidate = accepted.get(candidate.sourceIndex);
      return acceptedCandidate === undefined || !acceptedCandidate.lossless;
    });
    if (continuation.length > 0 || candidates.length < sourceRows.length) {
      const represented = new Set(candidates.map((candidate) => candidate.sourceIndex));
      const missingCandidates = sourceRows.flatMap((row, sourceIndex) =>
        represented.has(sourceIndex) ? [] : [{ sourceIndex, row }]
      );
      residual["browserDomQueryContinuation"] = {
        note: "DOM-query rows omitted or value-truncated by context admission; source indexes preserve DOM order. The source query's complete/truncated fields remain authoritative.",
        items: [
          ...continuation.map((candidate) => ({ sourceIndex: candidate.sourceIndex, row: candidate.source })),
          ...missingCandidates,
        ].sort((left, right) => left.sourceIndex - right.sourceIndex),
        returnedRows,
        matchedRows,
        sourceTruncated: root["truncated"] === true,
      };
    }
    return { grounding, body: browserJson(residual) };
  } catch {
    return undefined;
  }
}

function browserPresentation(content: string): BrowserPresentation | undefined {
  return browserDomQueryPresentation(content) ??
    browserAggregatePresentation(content) ??
    browserToolPresentation(content) ??
    browserGenericPresentation(content);
}

function browserGenericPresentation(content: string): BrowserPresentation | undefined {
  const parsed = parseGenericBrowserProtocol(content);
  if (parsed === undefined) return undefined;
  const grounding = `[BROWSER GROUNDING]\n${browserJson({
    protocol: BROWSER_GROUNDING_PROTOCOL,
    sourceProtocol: parsed.sourceProtocol,
  })}\n[/BROWSER GROUNDING]`;
  return { grounding, body: browserJson(parsed.root) };
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

/** Complete stable stringify (sorted object keys), without a recursive depth limit. */
function stableStringify(value: unknown): string {
  const parts: string[] = [];
  const ancestors = new WeakSet<object>();
  const pending: Array<{ value: unknown } | { text: string } | { leave: object }> = [{ value }];
  while (pending.length > 0) {
    const task = pending.pop()!;
    if ("text" in task) {
      parts.push(task.text);
      continue;
    }
    if ("leave" in task) {
      ancestors.delete(task.leave);
      continue;
    }
    const current = task.value;
    if (current === null || typeof current === "number" || typeof current === "boolean") {
      parts.push(String(current));
    } else if (typeof current === "string") {
      parts.push(JSON.stringify(current));
    } else if (typeof current === "object") {
      // Non-JSON cycles still terminate; repeated acyclic values serialize in full.
      if (ancestors.has(current)) {
        parts.push('"…"');
        continue;
      }
      ancestors.add(current);
      pending.push({ leave: current });
      if (Array.isArray(current)) {
        parts.push("[");
        pending.push({ text: "]" });
        for (let index = current.length - 1; index >= 0; index -= 1) {
          if (index in current) pending.push({ value: current[index] });
          if (index > 0) pending.push({ text: "," });
        }
      } else {
        const entries = Object.entries(current)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        parts.push("{");
        pending.push({ text: "}" });
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const [key, entry] = entries[index]!;
          pending.push({ value: entry }, { text: `${JSON.stringify(key)}:` });
          if (index > 0) pending.push({ text: "," });
        }
      }
    } else {
      parts.push('"?"');
    }
  }
  return parts.join("");
}

/**
 * Reuse key for a tool call: tool name + bounded stable-stringified arguments.
 * Same tool re-run with the same arguments (the common "re-read the same file"
 * pattern) lands on the same key — that is the second reference ARC promotes on.
 */
export function admissionKey(tool: string, args: unknown): string {
  const sig = args === undefined || args === null ? "" : stableStringify(args);
  const boundedSig = sig.length <= 200 ? sig : `sha256:${createHash("sha256").update(sig).digest("hex")}`;
  return `${tool}:${boundedSig}`;
}

// ---------------------------------------------------------------------------
// ContextAdmissionGate
// ---------------------------------------------------------------------------

export class ContextAdmissionGate {
  readonly protocol = OMEGA_CONTEXT_ADMISSION_PROTOCOL;

  private readonly admitFullMaxChars: number;
  private readonly headChars: number;
  private readonly tailChars: number;
  private readonly promoteAtRefs: number;
  private readonly promotedFullMaxChars: number;
  private readonly expandMaxChars: number;
  private readonly maxEntries: number;
  private readonly maxStoredChars: number;
  private readonly halveEvery: number;
  private readonly sketchMaxKeys: number;
  private readonly onEvent: ((event: AdmissionEvent) => void) | undefined;

  /** Insertion-ordered store (Map iteration order = eviction order). */
  private readonly store = new Map<string, StoreEntry>();
  private storedChars = 0;
  /** Bounded reference-frequency table (the admission sketch). */
  private readonly freq = new Map<string, number>();
  private admissions = 0;
  private counter = 0;

  constructor(options?: ContextAdmissionGateOptions) {
    this.admitFullMaxChars = Math.max(0, options?.admitFullMaxChars ?? DEFAULT_ADMIT_FULL_MAX_CHARS);
    this.headChars = Math.max(100, options?.headChars ?? DEFAULT_HEAD_CHARS);
    this.tailChars = Math.max(0, options?.tailChars ?? DEFAULT_TAIL_CHARS);
    this.promoteAtRefs = Math.max(1, options?.promoteAtRefs ?? DEFAULT_PROMOTE_AT_REFS);
    this.promotedFullMaxChars = Math.max(this.admitFullMaxChars, options?.promotedFullMaxChars ?? DEFAULT_PROMOTED_FULL_MAX_CHARS);
    this.expandMaxChars = Math.max(1_000, options?.expandMaxChars ?? DEFAULT_EXPAND_MAX_CHARS);
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxStoredChars = Math.max(10_000, options?.maxStoredChars ?? DEFAULT_MAX_STORED_CHARS);
    this.halveEvery = Math.max(1, options?.halveEvery ?? DEFAULT_HALVE_EVERY);
    this.sketchMaxKeys = Math.max(16, options?.sketchMaxKeys ?? DEFAULT_SKETCH_MAX_KEYS);
    this.onEvent = options?.onEvent;
  }

  /**
   * Admit one tool result into the transcript. Never throws; malformed input
   * (non-string content) degrades to verbatim admission of String(content).
   *
   * Decision ladder (bump the key's reference count FIRST, then decide):
   *   1. small (≤ admitFullMaxChars, or too small to shrink) → verbatim;
   *   2. key referenced ≥ promoteAtRefs times AND ≤ promotedFullMaxChars →
   *      promoted-full (the second reference earned the window);
   *   3. otherwise → pointer: store the full body, admit head + elision marker
   *      + tail. The marker names the id and the omega_expand call.
   * Browser-protocol results are structurally redacted before any admission mode.
   * Pointer results additionally put the complete grounding block before the
   * residual body when that sanitized presentation fits the configured store.
   * An unstorable browser result fails closed with an explicit bounded record,
   * no pointer id, and no eviction side effects.
   */
  admit(input: AdmitInput): AdmissionDecision {
    const content = typeof input.content === "string" ? input.content : String(input.content ?? "");
    const key = input.key !== undefined && input.key.length > 0 ? input.key : input.tool;
    const rawChars = content.length;
    const refs = this.touch(key);
    const browser = browserPresentation(content);
    if (browser !== undefined) {
      const browserStoredChars = browser.grounding.length + browser.body.length;
      if (browserStoredChars > this.maxStoredChars) {
        const fallback = `[BROWSER GROUNDING]\n${browserJson({
          protocol: BROWSER_GROUNDING_PROTOCOL,
          admission: {
            complete: false,
            expandable: false,
            omitted: true,
            reason: "sanitized browser output exceeds configured context-admission store capacity",
            sanitizedChars: browserStoredChars,
            maxStoredChars: this.maxStoredChars,
          },
        })}\n[/BROWSER GROUNDING]`;
        const budget = Math.min(this.expandMaxChars, this.maxStoredChars);
        return { mode: "verbatim", content: textStart(fallback, budget), rawChars };
      }
    }
    const browserContent = browser === undefined
      ? content
      : `${browser.grounding}\n[BROWSER BODY]\n${browser.body}`;

    const minShrinkable = this.headChars + this.tailChars + MARKER_ALLOWANCE_CHARS;
    if (rawChars <= this.admitFullMaxChars || rawChars <= minShrinkable) {
      return { mode: "verbatim", content: browserContent, rawChars };
    }
    if (refs >= this.promoteAtRefs && rawChars <= this.promotedFullMaxChars) {
      this.emit({ kind: "admission_promoted", tool: input.tool, rawChars, admittedChars: browserContent.length, refs });
      return { mode: "promoted-full", content: browserContent, rawChars };
    }

    this.counter += 1;
    const id = `x${this.counter}`;
    if (browser !== undefined) {
      const entry: StoreEntry = {
        id,
        key,
        tool: input.tool,
        content: browser.body,
        turn: input.turn,
        rawChars,
        browserGrounding: browser.grounding
      };
      this.store.set(id, entry);
      this.storedChars += this.entryStoredChars(entry);
      this.evictOverflow();

      const headLength = Math.min(this.headChars, browser.body.length);
      const tailLength = Math.min(this.tailChars, Math.max(0, browser.body.length - headLength));
      const head = textStart(browser.body, headLength);
      const tail = tailLength > 0 ? textEnd(browser.body, tailLength) : "";
      const elided = browser.body.length - head.length - tail.length;
      const admitted =
        `[STORED BROWSER OUTPUT ${id} — ${rawChars} chars original; browser grounding prioritized; ` +
        `${browser.body.length} chars remain after removing duplicated grounding evidence and binary/sensitive excess fields; ` +
        `showing first ${head.length}` +
        (tail.length > 0 ? ` + last ${tail.length}` : "") +
        `. If (and only if) the elided browser body is truly needed, call omega_expand {"id":"${id}"}.]\n` +
        browser.grounding +
        `\n[BROWSER BODY]\n` +
        head +
        `\n[… ${elided} browser body chars elided (${id}) …]` +
        (tail.length > 0 ? `\n${tail}` : "");
      this.emit({ kind: "admission_pointer", id, tool: input.tool, rawChars, admittedChars: admitted.length, refs });
      return { mode: "pointer", content: admitted, id, rawChars };
    }

    this.store.set(id, { id, key, tool: input.tool, content, turn: input.turn });
    this.storedChars += rawChars;
    this.evictOverflow();

    const head = textStart(content, this.headChars);
    const tail = this.tailChars > 0 ? textEnd(content, this.tailChars) : "";
    const elided = rawChars - head.length - tail.length;
    const admitted =
      `[STORED OUTPUT ${id} — ${rawChars} chars total; showing first ${head.length}` +
      (tail.length > 0 ? ` + last ${tail.length}` : "") +
      `. If (and only if) the elided middle is truly needed, call omega_expand {"id":"${id}"}.]\n` +
      head +
      `\n[… ${elided} chars elided (${id}) …]` +
      (tail.length > 0 ? `\n${tail}` : "");
    this.emit({ kind: "admission_pointer", id, tool: input.tool, rawChars, admittedChars: admitted.length, refs });
    return { mode: "pointer", content: admitted, id, rawChars };
  }

  /**
   * Recall a stored body by id. Counts as a REFERENCE on the entry's key (this
   * is the second touch that promotes future admissions of the same key).
   * Bodies above expandMaxChars come back head+tail sliced with truncated:true.
   * A miss (unknown or evicted id) returns ok:false — fail-soft, never throws.
   */
  expand(input: { id: string; turn: number }): ExpandResult {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    const entry = this.store.get(id);
    if (entry === undefined) {
      this.emit({ kind: "admission_expand_miss", id });
      return { ok: false, error: `no stored output "${id}" (unknown id, or evicted from the bounded store)` };
    }
    this.touch(entry.key);
    if (entry.browserGrounding !== undefined) {
      return this.expandBrowserEntry(entry);
    }
    if (entry.content.length <= this.expandMaxChars) {
      this.emit({ kind: "admission_expand", id, tool: entry.tool, rawChars: entry.content.length, admittedChars: entry.content.length });
      return { ok: true, content: entry.content, truncated: false };
    }
    const headBudget = Math.floor(this.expandMaxChars * 0.75);
    const tailBudget = this.expandMaxChars - headBudget;
    const sliced =
      textStart(entry.content, headBudget) +
      `\n[… ${entry.content.length - this.expandMaxChars} chars still elided (${id} exceeds the expand cap) …]\n` +
      textEnd(entry.content, tailBudget);
    this.emit({ kind: "admission_expand", id, tool: entry.tool, rawChars: entry.content.length, admittedChars: sliced.length });
    return { ok: true, content: sliced, truncated: true };
  }

  /** Observability snapshot (all counters are cheap reads). */
  stats(): { entries: number; storedChars: number; admissions: number; sketchKeys: number } {
    return { entries: this.store.size, storedChars: this.storedChars, admissions: this.admissions, sketchKeys: this.freq.size };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private entryStoredChars(entry: StoreEntry): number {
    return entry.content.length + (entry.browserGrounding?.length ?? 0);
  }

  /** Keep unbounded browser grounding whole; the existing expand cap applies only to the residual body. */
  private expandBrowserEntry(entry: StoreEntry): ExpandResult {
    const id = entry.id;
    const rawChars = entry.rawChars ?? entry.content.length;
    const prefix = `${entry.browserGrounding!}\n[BROWSER BODY]\n`;
    const full = prefix + entry.content;
    if (entry.content.length <= this.expandMaxChars) {
      this.emit({ kind: "admission_expand", id, tool: entry.tool, rawChars, admittedChars: full.length });
      return { ok: true, content: full, truncated: false };
    }

    const longestMarker = `\n[… ${entry.content.length} browser body chars still elided (${id} exceeds the expand cap) …]\n`;
    // Browser grounding is an intentionally unbounded provider/context-manager concern.
    // The expand limit governs the residual body alone, so it must not erase its tail.
    const bodyBudget = Math.max(0, this.expandMaxChars - longestMarker.length);
    const headBudget = Math.floor(bodyBudget * 0.75);
    const tailBudget = bodyBudget - headBudget;
    const omitted = entry.content.length - bodyBudget;
    const marker = `\n[… ${omitted} browser body chars still elided (${id} exceeds the expand cap) …]\n`;
    const sliced =
      prefix +
      textStart(entry.content, headBudget) +
      marker +
      (tailBudget > 0 ? textEnd(entry.content, tailBudget) : "");
    this.emit({ kind: "admission_expand", id, tool: entry.tool, rawChars, admittedChars: sliced.length });
    return { ok: true, content: sliced, truncated: true };
  }

  /** Bump a key's reference count; apply periodic halving + table bounds. Returns the new count. */
  private touch(key: string): number {
    this.admissions += 1;
    const next = (this.freq.get(key) ?? 0) + 1;
    this.freq.set(key, next);
    if (this.admissions % this.halveEvery === 0) {
      // TinyLFU aging: halve every counter, drop zeros — O(keys), bounded by sketchMaxKeys.
      for (const [k, v] of this.freq) {
        const halved = Math.floor(v / 2);
        if (halved === 0) this.freq.delete(k);
        else this.freq.set(k, halved);
      }
    }
    if (this.freq.size > this.sketchMaxKeys) {
      // Bound the table: drop the lowest-count keys first (ties: oldest insertion first).
      const excess = this.freq.size - this.sketchMaxKeys;
      const byCount = [...this.freq.entries()].sort((a, b) => a[1] - b[1]).slice(0, excess);
      for (const [k] of byCount) this.freq.delete(k);
    }
    return this.freq.get(key) ?? next;
  }

  /** Evict oldest entries while either store bound is exceeded. */
  private evictOverflow(): void {
    while (this.store.size > this.maxEntries || this.storedChars > this.maxStoredChars) {
      const oldest = this.store.keys().next();
      if (oldest.done === true) break;
      const entry = this.store.get(oldest.value);
      this.store.delete(oldest.value);
      if (entry !== undefined) {
        this.storedChars -= this.entryStoredChars(entry);
        this.emit({ kind: "admission_evicted", id: entry.id, tool: entry.tool, rawChars: entry.rawChars ?? entry.content.length });
      }
    }
  }

  /** Fail-soft event emission. */
  private emit(event: AdmissionEvent): void {
    if (this.onEvent === undefined) return;
    try {
      this.onEvent(event);
    } catch {
      /* observability must never break admission */
    }
  }
}
import { textEnd, textStart } from "./society-text-cut.js";
