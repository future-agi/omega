// Many dataset rows in one call, and a row filter for a dataset read. `addRows` checks every row first, then sends them
// as JSON Lines to the server's bulk route in batches, one after another; the server adds each batch whole or not at all.
// The filter runs on the client over the rows one read returns.

import { STUDIO_DEFAULT_MAX_BODY_BYTES } from "@omega/studio-protocol";
import { RemoteAgentError } from "./errors.js";
import type { RemoteDataset, RemoteDatasetRow, RemoteSignalOptions } from "./types.js";

/** The most rows one bulk request may carry (the server's limit). */
export const DATASET_BULK_BATCH_LIMIT = 1000;
/** The batch size `addRows` uses when none is given. */
export const DATASET_BULK_BATCH_DEFAULT = 100;
/** The most bytes one bulk request may carry (the server's body limit, STUDIO_DEFAULT_MAX_BODY_BYTES in the protocol). */
export const DATASET_BULK_BODY_LIMIT = STUDIO_DEFAULT_MAX_BODY_BYTES;
/** The content type of a bulk request: one JSON object per line. */
export const DATASET_BULK_CONTENT_TYPE = "application/x-ndjson";

const SPLIT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ROW_FIELDS = ["input", "output", "split"];
const FILTER_FIELDS = ["split", "input", "output"];

const invalid = (message: string) => new RemoteAgentError(null, "invalid_request", message);
const own = (holder: Record<string, unknown>, key: string): unknown => Object.hasOwn(holder, key) ? holder[key] : undefined;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const utf8 = new TextEncoder();
/** A string UTF-8 cannot encode: a surrogate with no partner. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Each row as the line it is sent as; throws `invalid_request` naming the first bad row and field, or a row that alone is over the body limit. */
export function datasetBulkLines(rows: unknown, isPlainRecord: (value: unknown) => value is Record<string, unknown>,
  maskText: (text: string) => string): string[] {
  if (!Array.isArray(rows) || rows.length === 0) throw invalid("rows is a non-empty array of rows ({ input, output?, split? }).");
  return Array.from({ length: rows.length }, (_, index) => {
    const row: unknown = rows[index], at = `rows[${index}]`;
    if (!isPlainRecord(row)) throw invalid(`${at} is a plain JSON object with input and, optionally, output and split.`);
    const other = Object.keys(row).find((key) => !ROW_FIELDS.includes(key));
    if (other !== undefined) throw invalid(maskText(`${at} has no field ${other}; a row takes input, output and split.`));
    if (!Object.hasOwn(row, "input")) throw invalid(`${at}.input is required.`);
    const line = Object.create(null) as Record<string, unknown>;
    line.input = own(row, "input");
    const output = own(row, "output");
    if (output !== undefined && output !== null) line.output = output;
    const split = own(row, "split");
    if (split !== undefined) {
      if (typeof split !== "string" || !SPLIT.test(split)) {
        throw invalid(`${at}.split is a split name: 1 to 64 letters, digits or . _ : -, starting with a letter or digit.`);
      }
      line.split = split;
    }
    const text = encodeLine(line, at, maskText);
    const size = utf8.encode(text).length + 1;
    if (size > DATASET_BULK_BODY_LIMIT) throw invalid(`${at} is ${size} bytes; a request carries at most ${DATASET_BULK_BODY_LIMIT} bytes.`);
    return text;
  });
}

interface JsonPath {
  readonly parent: JsonPath | undefined;
  readonly key: string;
  readonly index: boolean;
}

interface JsonAncestor {
  readonly parent: JsonAncestor | undefined;
  readonly value: object;
  readonly path: JsonPath | undefined;
}

function jsonLocation(at: string, path: JsonPath | undefined): string {
  const segments: string[] = [];
  for (let part = path; part !== undefined; part = part.parent) {
    const { key, index } = part;
    segments.push(index ? `[${key}]` : /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`);
  }
  return at + segments.reverse().join("");
}

function boxed(value: object, valueOf: (this: object) => unknown): boolean {
  try { valueOf.call(value); return true; } catch { return false; }
}

function encodeLine(line: Record<string, unknown>, at: string, maskText: (text: string) => string): string {
  const { isRawJSON } = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };
  const active = new Set<object>();
  let ancestor: JsonAncestor | undefined;
  let validationError: RemoteAgentError | undefined;
  try {
    // The replacer sees the value after toJSON, and its receiver is the holder JSON is visiting.
    return JSON.stringify(line, function (this: object, key: string, value: unknown): unknown {
      while (ancestor !== undefined && ancestor.value !== this) {
        active.delete(ancestor.value);
        ancestor = ancestor.parent;
      }
      const path: JsonPath | undefined = ancestor === undefined ? undefined : {
        parent: ancestor.path, key, index: Array.isArray(this)
      };
      const fail = (rule: string) => (validationError = invalid(`${maskText(jsonLocation(at, path))} ${rule}`));
      if (isRawJSON?.(value)) throw fail("is a raw JSON fragment; supply its JSON value instead.");
      if (LONE_SURROGATE.test(key)) throw fail("has an object key with a lone surrogate; JSON text must be valid UTF-8.");
      if (typeof value === "object" && value !== null && value !== line && !Array.isArray(value)) {
        // Match JSON.stringify's coercions for wrappers, checking the values that would reach the wire.
        if (boxed(value, Number.prototype.valueOf)) value = +(value as number | object);
        else if (boxed(value, String.prototype.valueOf)) value = String(value);
        else if (boxed(value, BigInt.prototype.valueOf)) throw fail("is a bigint object, which JSON cannot serialize.");
      }
      if (typeof value === "string" && LONE_SURROGATE.test(value)) throw fail("is a string with a lone surrogate; JSON text must be valid UTF-8.");
      if (typeof value === "number") {
        if (!Number.isFinite(value)) throw fail(`is ${value}, a non-finite number; JSON requires finite numbers.`);
        if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
          throw fail(`is an integer outside the inclusive safe range ${Number.MIN_SAFE_INTEGER} to ${Number.MAX_SAFE_INTEGER}.`);
        }
      }
      if (typeof value === "bigint") throw fail("is a bigint, which JSON cannot serialize.");
      if (this === line && (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol")) {
        throw fail(`is a ${typeof value}, which JSON cannot serialize as a row field.`);
      }
      if (typeof value === "object" && value !== null) {
        if (active.has(value)) throw fail("forms a cycle, which JSON cannot serialize.");
        active.add(value);
        ancestor = { parent: ancestor, value, path };
      }
      return value;
    });
  } catch (error) {
    if (validationError !== undefined && error === validationError) throw validationError;
    throw invalid(`${at} cannot be serialized as JSON.`);
  }
}

/** The batch size given, checked: a whole number from 1 to the server's limit. */
export function datasetBatchSize(value: unknown): number {
  if (value === undefined) return DATASET_BULK_BATCH_DEFAULT;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > DATASET_BULK_BATCH_LIMIT) {
    throw invalid(`batchSize is a whole number from 1 to ${DATASET_BULK_BATCH_LIMIT}.`);
  }
  return value;
}

export function datasetUploadId(value: unknown): string {
  if (value === undefined) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (typeof value !== "string" || value.length < 1 || value.length > 200 || /[^\x21-\x7e]/.test(value)) {
    throw invalid("idempotencyKey must be 1 to 200 visible ASCII characters without spaces.");
  }
  return value;
}

/** A row for `datasets.addRows`: its input, its reference output (null or left out: none) and its split. */
export interface RemoteDatasetNewRow {
  readonly input: unknown;
  readonly output?: unknown;
  readonly split?: string;
}

/** Options for `datasets.addRows`. */
export interface RemoteDatasetAddRowsOptions extends RemoteSignalOptions {
  /** How many rows each request carries (1 to 1000, default 100). */
  readonly batchSize?: number;
  /** Save this upload ID to replay the same batches. If omitted, the SDK generates a new ID for each call. */
  readonly idempotencyKey?: string;
}

/** `datasets.get` options: a row filter applied on the client. */
export interface RemoteDatasetGetOptions extends RemoteSignalOptions {
  readonly rows?: RemoteDatasetRowFilter;
}

/** JSON data describing why a batch stopped. A missing HTTP status is represented by `null`. */
export interface RemoteDatasetBatchFailure {
  readonly name: "RemoteAgentError" | "AbortError";
  readonly message: string;
  readonly status: number | null;
  readonly code: string;
  readonly outcome: "refused" | "unknown";
}

/**
 * The batch that stopped the call: its zero-based batch and first row indexes, its size and the error.
 * `refused` describes this attempt. A 409 is a refusal only when the server identifies it as `invalid_dataset`.
 * A refusal on replay does not resolve an earlier unknown outcome.
 */
export interface RemoteDatasetBatchError {
  readonly batch: number;
  readonly firstRow: number;
  readonly rowCount: number;
  readonly refused: boolean;
  /** The upload ID, with the token masked. */
  readonly idempotencyKey: string;
  readonly error: RemoteDatasetBatchFailure;
}

/**
 * `datasets.addRows`'s answer. `complete` is false when a batch fails after an acknowledged batch. `notSent` counts
 * the later batches' rows, plus the failed batch's rows if the server refused it. To replay, pass the same upload ID,
 * ordered rows, batch size and a fresh signal to the same server, store, principal, authorization filter and stamp
 * within 24 hours.
 */
export interface RemoteDatasetRowsAddedAll {
  readonly protocol: "studio-datasets/1";
  readonly dataset: string;
  /** How many rows were acknowledged, including replays. */
  readonly added: number;
  /** The row total reported by the last acknowledged batch. */
  readonly rows: number;
  /** How many batches were acknowledged, including replays. */
  readonly batches: number;
  /** How many of the acknowledged batches were replays. */
  readonly replayed: number;
  readonly complete: boolean;
  readonly errors: readonly RemoteDatasetBatchError[];
  /** Rows not sent or refused on this attempt. */
  readonly notSent: number;
}

/** Evidence recorded by the exchange, independent of exceptions supplied by hooks or abort signals. */
export interface DatasetBatchExchange {
  status?: number;
  error?: RemoteAgentError;
  wireCode?: unknown;
  earlierReservation?: boolean;
  location?: string | null;
  replayed?: boolean;
  hookFailed?: true;
  interruption?: "aborted" | "timeout";
}

const IDEMPOTENCY_CONFLICT = "This Idempotency-Key was used for a different dataset batch. Restore the saved dataset, rows, row order, and batch size, then replay with the same upload ID. A new upload ID appends a second copy of rows already stored.";
const IDEMPOTENCY_IN_FLIGHT = "A dataset batch with this Idempotency-Key is still in flight. Wait, then replay with the same upload ID, dataset, rows, row order, and batch size.";

/** Sends each batch once and stops at the first failure. A partial result requires an acknowledged batch. */
export async function sendDatasetBatches(
  dataset: string, lines: readonly string[], batchSize: number, uploadId: string, maskText: (text: string) => string,
  send: (body: string, key: string, exchange: DatasetBatchExchange) => Promise<unknown>
): Promise<RemoteDatasetRowsAddedAll> {
  let added = 0, rows = 0, batches = 0, replayed = 0;
  const sizes = lines.map((line) => utf8.encode(line).length + 1);
  for (let first = 0, end = 0; first < lines.length; first = end) {
    let bytes = 0;
    end = first;
    while (end < lines.length && end - first < batchSize && (end === first || bytes + sizes[end]! <= DATASET_BULK_BODY_LIMIT)) bytes += sizes[end++]!;
    const batch = lines.slice(first, end);
    const observation: DatasetBatchExchange = {};
    try {
      const answer = await send(`${batch.join("\n")}\n`, `dataset-bulk:${uploadId}:${batches}`, observation);
      const kept = isObject(answer) ? own(answer, "added") : undefined;
      const total = isObject(answer) ? own(answer, "rows") : undefined;
      const echoed = isObject(answer) ? own(answer, "dataset") : undefined;
      const matches = echoed === dataset || (typeof echoed === "string" && echoed.includes("[redacted]")
        && observation.location === `/studio/v1/datasets/${encodeURIComponent(dataset)}`);
      if (observation.status === 201 && isObject(answer) && own(answer, "protocol") === "studio-datasets/1" && matches
        && Array.isArray(kept) && kept.length === batch.length && kept.every((row: unknown) => isObject(row) && Object.hasOwn(row, "input"))
        && typeof total === "number" && Number.isSafeInteger(total) && total >= kept.length) {
        const marker = own(answer, "replayed");
        if (typeof marker === "boolean" ? marker : observation.replayed) replayed += 1;
        added += kept.length;
        rows = total;
        batches += 1;
        continue;
      }
    } catch (error) {
      if (observation.hookFailed && batches === 0) throw error;
      // The exchange records the origin of a failure without relying on the thrown value.
    }
    const error = observation.error;
    const refused = error !== undefined && error.status !== null && error.status >= 400 && error.status < 500
      && (error.status !== 409 || observation.wireCode === "invalid_dataset");
    const aborted = observation.interruption === "aborted";
    const status = aborted ? null : observation.status ?? null;
    const code = observation.interruption ?? error?.code
      ?? (observation.hookFailed ? "request_hook_error" : status === null ? "network_error" : "invalid_response");
    const message = status === 422 && observation.wireCode === "idempotency_conflict" && !observation.earlierReservation ? IDEMPOTENCY_CONFLICT
      : status === 409 && observation.wireCode === "idempotency_in_flight" ? IDEMPOTENCY_IN_FLIGHT
      : refused ? error.message : `Dataset batch ${batches} outcome unknown: may have been stored.`;
    const outcome = refused ? "refused" : "unknown";
    const progress = { batch: batches, firstRow: first, rowCount: batch.length, refused, idempotencyKey: maskText(uploadId) };
    if (batches === 0) {
      throw Object.assign(new RemoteAgentError(status, code, message, error?.details), progress, { outcome });
    }
    const failure: RemoteDatasetBatchFailure = {
      name: aborted ? "AbortError" : "RemoteAgentError", message, status, code, outcome
    };
    return {
      protocol: "studio-datasets/1", dataset, added, rows, batches, replayed, complete: false,
      errors: [{ ...progress, error: failure }],
      notSent: lines.length - first - (refused ? 0 : batch.length)
    };
  }
  return { protocol: "studio-datasets/1", dataset, added, rows, batches, replayed, complete: true, errors: [], notSent: 0 };
}

/**
 * Which rows `datasets.get` keeps, matched on the client after the whole dataset is read: rows of the named split (or
 * splits), and rows whose input or output contains the given JSON (an object's named fields match, in any depth; each
 * item of an array matches some item; any other value is equal).
 */
export interface RemoteDatasetRowFilter {
  readonly split?: string | readonly string[];
  readonly input?: unknown;
  readonly output?: unknown;
}

/** The filter given, checked; undefined keeps every row. */
export function datasetRowFilter(value: unknown): ((row: RemoteDatasetRow) => boolean) | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw invalid("rows is a filter object with split, input or output.");
  const other = Object.keys(value).find((key) => !FILTER_FIELDS.includes(key));
  if (other !== undefined) throw invalid(`rows has no field ${other}; a row filter takes split, input and output.`);
  const split = own(value, "split");
  const splits = split === undefined ? undefined : typeof split === "string" ? [split] : split;
  if (splits !== undefined && (!Array.isArray(splits) || splits.length === 0 || !splits.every((one) => typeof one === "string"))) {
    throw invalid("rows.split is a split name or a non-empty array of split names.");
  }
  const has = (key: string) => Object.hasOwn(value, key);
  const input = own(value, "input"), output = own(value, "output");
  return (row) => {
    const record = row as unknown as Record<string, unknown>;
    if (splits !== undefined && !(splits as readonly string[]).includes(own(record, "split") as string)) return false;
    if (has("input") && !contains(own(record, "input"), input)) return false;
    if (has("output") && !contains(own(record, "output"), output)) return false;
    return true;
  };
}

/** The dataset with only the rows the filter keeps. */
export function filteredDataset(dataset: RemoteDataset, keep: ((row: RemoteDatasetRow) => boolean) | undefined): RemoteDataset {
  if (keep === undefined || !isObject(dataset)) return dataset;
  const rows = own(dataset as unknown as Record<string, unknown>, "rows");
  return Array.isArray(rows) ? { ...dataset, rows: (rows as RemoteDatasetRow[]).filter(keep) } : dataset;
}

function contains(value: unknown, wanted: unknown): boolean {
  if (Array.isArray(wanted)) return Array.isArray(value) && wanted.every((item) => value.some((one: unknown) => contains(one, item)));
  if (isObject(wanted)) {
    return isObject(value) && !Array.isArray(value) && Object.keys(wanted).every((key) => Object.hasOwn(value, key) && contains(value[key], wanted[key]));
  }
  return value === wanted;
}
