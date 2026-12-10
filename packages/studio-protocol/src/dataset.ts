// Local datasets (OD4): one concern, the shapes. A dataset is a named list of rows, each an input and the
// output it led to, kept as one JSON Lines file per dataset beside the dev store (by default
// `.omega/studio/datasets/scopes/<key hash>/<name>.jsonl`, one folder per scope; without scopes, the folder of the unstamped key), so a developer can read, edit and commit it. "Keep as a test" on
// a step of a run writes that step's turn as a row (the input the run was started with and its answer, since
// a test runs the whole agent again) and remembers the step it came from; a row can also be written by hand. The server writes a row as its responses show it (manifest env values
// redacted), so the file never holds one in the clear. Nothing here leaves the machine and no account is
// involved.
//
// Browser-safe: types, parsers and pure helpers only.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { StudioProtocolError } from "./errors.js";
import { assertJsonDepth, isJsonObject, isJsonValue, type JsonValue } from "./json.js";

export const STUDIO_DATASETS_PROTOCOL = "studio-datasets/1";
/** A dataset name is its file name: letters, digits, `_` and `-`, starting with a letter or digit. */
export const STUDIO_DATASET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A dataset version token: a positive integer or `v<n>` (e.g. `1`, `v1`). */
export const STUDIO_DATASET_VERSION_PATTERN = /^v?([1-9][0-9]{0,14})$/;
/** The most rows one dataset may hold. */
export const STUDIO_DATASET_ROW_LIMIT = 10_000;
/** A row's split name: a letter or digit, then letters, digits and . _ : - (1 to 64 characters; the feedback-key pattern, shorter). */
export const STUDIO_DATASET_SPLIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** The most rows one bulk request adds. */
export const STUDIO_DATASET_BULK_ROW_LIMIT = 1000;
/** The most bad lines a refused bulk request lists. */
export const STUDIO_DATASET_BULK_ERROR_LIMIT = 100;
/** The request body types of a bulk request: one JSON object per line, or CSV with a header row. */
export const STUDIO_DATASET_BULK_CONTENT_TYPES = { jsonl: "application/x-ndjson", csv: "text/csv" } as const;
/** A bulk request's format: `jsonl` (JSON Lines) or `csv`. */
export type StudioDatasetBulkFormat = keyof typeof STUDIO_DATASET_BULK_CONTENT_TYPES;

/** Where a row came from: the step of a run it copies. */
export interface StudioDatasetRowSource {
  readonly runId: string;
  readonly nodeId: string;
  /** The superstep of the step (the node's newest record at or before it). */
  readonly superstep: number;
  /** The entry the run belongs to, when Studio knows it. */
  readonly entryId: string | null;
}

export interface StudioDatasetRow {
  /** Unique within the dataset; a hand-written line without one is `line-<n>`. */
  readonly id: string;
  /** What an experiment gives the entry as its run input. */
  readonly input: JsonValue;
  /** The output the input led to (the reference); null when none was recorded. */
  readonly output: JsonValue | null;
  readonly source: StudioDatasetRowSource | null;
  readonly createdAt: string | null;
  /** The split the row belongs to (an experiment may run one split); absent when it has none. */
  readonly split?: string;
}

export interface StudioDatasetSummary {
  readonly name: string;
  readonly rows: number;
  /** When the dataset last changed; null when Studio cannot tell. */
  readonly updatedAt: string | null;
  /**
   * The agents (entry ids) its rows were kept from, each once, in the order they first appear; empty when every row
   * was written by hand. A page lists an agent's tests by it.
   */
  readonly entries: readonly string[];
}

/** `GET /studio/v1/datasets`. */
export interface StudioDatasetList {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  /** The directory the datasets are kept in; null when this server keeps them in memory only. */
  readonly location: string | null;
  readonly datasets: readonly StudioDatasetSummary[];
}

/** `GET /studio/v1/datasets/{name}`. */
export interface StudioDataset {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly name: string;
  /** The dataset's file; null when this server keeps datasets in memory only. */
  readonly location: string | null;
  readonly rows: readonly StudioDatasetRow[];
}

/** The step of a run to keep as a test: its turn is the row (the run's input and answer), the step its source. */
export interface StudioDatasetStepRef {
  readonly runId: string;
  readonly nodeId: string;
  /** The step's superstep; absent: the node's newest step in the run. */
  readonly superstep?: number;
}

/** A step's turn as the person edited it before keeping it: what the row holds instead (no output: none, null). */
export interface StudioDatasetRowEdit {
  readonly input: JsonValue;
  readonly output?: JsonValue | null;
}

/**
 * `POST /studio/v1/datasets/{name}/rows`: a step of a run (its turn, or that turn as edited, still kept from the step),
 * or a row written by hand.
 */
export type StudioDatasetRowRequest =
  | { readonly step: StudioDatasetStepRef; readonly edited?: StudioDatasetRowEdit; readonly split?: string }
  | { readonly input: JsonValue; readonly output?: JsonValue | null; readonly split?: string };

/**
 * `PATCH /studio/v1/datasets/{name}/rows/{rowId}`: replaces the row's input, its reference output (null: none), or
 * both; its id, source and time stay. Rows carry no revision, so the last write wins.
 */
export interface StudioDatasetRowUpdate {
  readonly input?: JsonValue;
  readonly output?: JsonValue | null;
  /** The row's split; null: none. */
  readonly split?: string | null;
}

/** One row of a bulk request, as its line or CSV record gave it. */
export interface StudioDatasetBulkRow {
  readonly input: JsonValue;
  readonly output?: JsonValue;
  readonly split?: string;
}

/** What `POST /studio/v1/datasets/{name}/rows:bulk` answers: every row added, in order. */
export interface StudioDatasetRowsAdded {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  readonly added: readonly StudioDatasetRow[];
  /** How many rows the dataset held when the batch was first acknowledged. */
  readonly rows: number;
  /** True on a keyed replay, false on a fresh append; older servers may omit it and use `Idempotent-Replayed` on replay. */
  readonly replayed?: boolean;
}

/** One line (or CSV record) a bulk request refused: where it is and why, never its value. */
export interface StudioDatasetBulkError {
  readonly line: number;
  readonly reason: string;
}

/** What `PATCH /studio/v1/datasets/{name}/rows/{rowId}` answers: the row as edited. */
export interface StudioDatasetRowUpdated {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  /** The row as it is now. */
  readonly row: StudioDatasetRow;
  /** How many rows the dataset holds. */
  readonly rows: number;
}

/** `GET /studio/v1/runs/{runId}/test-row`: the row Keep as a test would keep from a step (nothing is written). */
export interface StudioDatasetRowPreview {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly input: JsonValue;
  readonly output: JsonValue | null;
  readonly source: StudioDatasetRowSource;
}

export interface StudioDatasetRowAdded {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  readonly row: StudioDatasetRow;
  /** How many rows the dataset holds now. */
  readonly rows: number;
}

export interface StudioDatasetDeleted {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  /** How many rows it held. */
  readonly rows: number;
}

export interface StudioDatasetRowDeleted {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  readonly rowId: string;
  readonly rows: number;
}

/** The mutation kind that produced a dataset version snapshot. */
export type StudioDatasetVersionOperation = "add" | "import" | "update" | "delete" | "snapshot";

/** Supported dataset version operation names. */
export const STUDIO_DATASET_VERSION_OPERATIONS: readonly StudioDatasetVersionOperation[] = ["add", "import", "update", "delete", "snapshot"];

/** Metadata for one immutable dataset version snapshot. */
export interface StudioDatasetVersionSummary {
  readonly version: number;
  /** Human label for the version (`v1`, `v2`, ...). */
  readonly label: string;
  readonly createdAt: string;
  readonly rows: number;
  readonly operation: StudioDatasetVersionOperation;
}

/** `GET /studio/v1/datasets/{datasetName}/versions`. */
export interface StudioDatasetVersionList {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  readonly currentVersion: number;
  readonly versions: readonly StudioDatasetVersionSummary[];
}

/** `GET /studio/v1/datasets/{datasetName}/versions/{version}`: immutable as-of snapshot of a dataset. */
export interface StudioDatasetVersion {
  readonly protocol: typeof STUDIO_DATASETS_PROTOCOL;
  readonly dataset: string;
  readonly version: number;
  readonly label: string;
  readonly createdAt: string;
  readonly operation: StudioDatasetVersionOperation;
  readonly rows: readonly StudioDatasetRow[];
}

const ROW_KEYS = ["id", "input", "output", "source", "createdAt", "split"];
const SOURCE_KEYS = ["runId", "nodeId", "superstep", "entryId"];
const ROW_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Formats a positive dataset version number as `v<n>`. */
export function formatStudioDatasetVersion(version: number): string {
  return `v${version}`;
}

/** Parses a dataset version from a path segment (`v1` or `1`) or a positive safe integer. */
export function parseStudioDatasetVersion(value: unknown, field = "version"): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 1) return value;
    throw badRequest(`${field} must be a positive dataset version (e.g. 1 or v1)`, { field });
  }
  if (typeof value === "string") {
    const match = STUDIO_DATASET_VERSION_PATTERN.exec(value);
    if (match !== null) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
    }
  }
  throw badRequest(`${field} must be a positive dataset version (e.g. 1 or v1)`, { field });
}

/** A dataset name from a path or a request: 400 when it cannot be a file name. */
export function parseStudioDatasetName(value: unknown, field = "dataset"): string {
  if (typeof value !== "string" || !STUDIO_DATASET_NAME_PATTERN.test(value)) {
    throw new StudioProtocolError("invalid_request",
      `${field} must be a dataset name: 1 to 64 letters, digits, _ or -, starting with a letter or digit`, 400, { field });
  }
  return value;
}

/** A split name: 400 naming `split` when it is not one. */
export function parseStudioDatasetSplit(value: unknown, field = "split"): string {
  if (typeof value !== "string" || !STUDIO_DATASET_SPLIT_PATTERN.test(value)) {
    throw badRequest(`${field} must be a split name: 1 to 64 letters, digits or . _ : -, starting with a letter or digit`, { field });
  }
  return value;
}

/** `POST /datasets/{name}/rows`. */
export function parseStudioDatasetRowRequest(value: unknown): StudioDatasetRowRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  assertJsonDepth(value);
  if (!isJsonObject(value)) throw badRequest("A dataset row request must be a JSON object");
  if (value.step !== undefined) {
    only(value, ["step", "edited", "split"], "A step row request");
    const step = value.step;
    if (!isJsonObject(step)) throw badRequest("step must be { runId, nodeId, superstep? }", { field: "step" });
    only(step, ["runId", "nodeId", "superstep"], "step");
    if (!text(step.runId)) throw badRequest("step.runId must be a run id", { field: "step.runId" });
    if (!text(step.nodeId)) throw badRequest("step.nodeId must be a node id", { field: "step.nodeId" });
    if (step.superstep !== undefined && !superstep(step.superstep)) {
      throw badRequest("step.superstep must be a whole number of at least 0", { field: "step.superstep" });
    }
    const split = Object.hasOwn(value, "split") ? { split: parseStudioDatasetSplit(value.split) } : {};
    if (!Object.hasOwn(value, "edited")) return { step: step as unknown as StudioDatasetStepRef, ...split };
    const edited = value.edited;
    if (!isJsonObject(edited)) throw badRequest("edited must be { input, output? }", { field: "edited" });
    only(edited, ["input", "output"], "edited");
    if (!Object.hasOwn(edited, "input")) throw badRequest("edited gives the row's input (edited.input)", { field: "edited.input" });
    return {
      step: step as unknown as StudioDatasetStepRef,
      edited: Object.hasOwn(edited, "output") ? { input: edited.input!, output: edited.output! } : { input: edited.input! },
      ...split
    };
  }
  only(value, ["input", "output", "split"], "A row request");
  if (!Object.hasOwn(value, "input")) throw badRequest("A row request names a step (step) or gives the row's input (input)", { field: "input" });
  const split = Object.hasOwn(value, "split") ? { split: parseStudioDatasetSplit(value.split) } : {};
  return value.output === undefined ? { input: value.input!, ...split } : { input: value.input!, output: value.output, ...split };
}

/** `PATCH /datasets/{name}/rows/{rowId}`: its own input and/or output, nothing else; 400 when it changes nothing. */
export function parseStudioDatasetRowUpdate(value: unknown): StudioDatasetRowUpdate {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  assertJsonDepth(value);
  if (!isJsonObject(value)) throw badRequest("A dataset row update must be a JSON object");
  only(value, ["input", "output", "split"], "A row update");
  const input = Object.hasOwn(value, "input"), output = Object.hasOwn(value, "output"), split = Object.hasOwn(value, "split");
  if (!input && !output && !split) throw badRequest("A row update gives the row's input, its output, its split, or any of them", { field: "input" });
  return {
    ...(input ? { input: value.input! } : {}), ...(output ? { output: value.output! } : {}),
    ...(split ? { split: value.split === null ? null : parseStudioDatasetSplit(value.split) } : {})
  };
}

/**
 * One stored row (a line of the dataset's file). A line that is not one is a 409 `invalid_dataset` naming the
 * line: the request was fine, the file is in a state Studio will not guess about (fix or remove the line).
 */
export function parseStudioDatasetRow(value: unknown, line: number, dataset: string): StudioDatasetRow {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  assertJsonDepth(value);
  const fail = (message: string) => invalidDatasetFile(dataset, line, message);
  if (!isJsonObject(value)) throw fail("is not a JSON object");
  const extra = Object.keys(value).find((key) => !ROW_KEYS.includes(key));
  if (extra !== undefined) throw fail(`${extra} is not a row field (${ROW_KEYS.join(", ")})`);
  if (!Object.hasOwn(value, "input") || !isJsonValue(value.input)) throw fail("has no input");
  if (value.id !== undefined && (typeof value.id !== "string" || !ROW_ID.test(value.id))) throw fail("id must be 1 to 128 of A-Z a-z 0-9 _ . : -");
  if (value.createdAt !== undefined && value.createdAt !== null && (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt)))) {
    throw fail("createdAt must be a date");
  }
  if (value.split !== undefined && (typeof value.split !== "string" || !STUDIO_DATASET_SPLIT_PATTERN.test(value.split))) {
    throw fail("split must be 1 to 64 of A-Z a-z 0-9 . _ : -, starting with a letter or digit");
  }
  return {
    id: typeof value.id === "string" ? value.id : `line-${line}`,
    input: value.input!,
    output: value.output === undefined ? null : value.output,
    source: value.source === undefined || value.source === null ? null : parseSource(value.source, fail),
    createdAt: typeof value.createdAt === "string" ? value.createdAt : null,
    ...(typeof value.split === "string" ? { split: value.split } : {})
  };
}

/** One row as its dataset file holds it: one line of JSON (no newline inside). */
export function studioDatasetRowLine(row: StudioDatasetRow): string {
  return JSON.stringify({
    id: row.id, input: row.input, output: row.output, ...(row.source === null ? {} : { source: row.source }),
    ...(row.createdAt === null ? {} : { createdAt: row.createdAt }), ...(row.split === undefined ? {} : { split: row.split })
  });
}

const BULK_FIELDS = ["input", "output", "reference", "split"];

/**
 * The rows of a bulk request body: JSONL (one row object per line: input, output or reference, split) or CSV (a header
 * row naming those columns; input and reference cells are JSON). All or nothing: every bad line is listed with its line
 * number and a reason that never repeats what the line held, as a 422 `invalid_rows`; so is a body with no rows or with more
 * than `STUDIO_DATASET_BULK_ROW_LIMIT`.
 */
export function parseStudioDatasetBulk(text: string, format: StudioDatasetBulkFormat): StudioDatasetBulkRow[] {
  const errors: StudioDatasetBulkError[] = [];
  const rows: StudioDatasetBulkRow[] = [];
  const bad = (line: number, reason: string) => { errors.push({ line, reason }); };
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (format === "jsonl") {
    body.split(/\r\n|\r|\n/).forEach((raw, index) => {
      if (raw.trim() === "") return;
      let value: unknown;
      try { value = JSON.parse(raw); } catch { bad(index + 1, "is not JSON"); return; }
      refuseProviderFileId(value);
      refuseMcpServers(value);
      assertJsonDepth(value);
      if (!isJsonObject(value)) { bad(index + 1, "is not a JSON object"); return; }
      const row = bulkRow(value, (reason) => bad(index + 1, reason));
      if (row !== undefined) rows.push(row);
    });
  } else {
    const records = csvRecords(body, bad);
    const header = records[0];
    const names = header === undefined ? [] : header.cells.map((cell) => cell.trim());
    if (header !== undefined) {
      if (names.some((name) => !BULK_FIELDS.includes(name)) || new Set(names).size !== names.length) {
        bad(header.line, `the header may name only ${BULK_FIELDS.join(", ")}, each once`);
      } else if (!names.includes("input")) bad(header.line, "the header needs an input column");
    }
    if (errors.length === 0) {
      for (const record of records.slice(1)) {
        if (record.cells.length === 1 && record.cells[0]!.trim() === "") continue;
        if (record.cells.length !== names.length) { bad(record.line, `has ${record.cells.length} cells, the header has ${names.length}`); continue; }
        const object: Record<string, unknown> = {};
        let ok = true;
        names.forEach((name, column) => {
          const cell = record.cells[column]!;
          if (name === "split") { if (cell.trim() !== "") object.split = cell.trim(); return; }
          if (cell.trim() === "") { if (name === "input") { bad(record.line, "input is empty"); ok = false; } return; }
          try { object[name] = JSON.parse(cell); } catch { bad(record.line, `${name} is not JSON`); ok = false; }
        });
        if (!ok) continue;
        refuseProviderFileId(object);
        refuseMcpServers(object);
        assertJsonDepth(object);
        const row = bulkRow(object, (reason) => bad(record.line, reason));
        if (row !== undefined) rows.push(row);
      }
    }
  }
  if (errors.length === 0 && rows.length === 0) bad(1, "has no rows");
  if (errors.length === 0 && rows.length > STUDIO_DATASET_BULK_ROW_LIMIT) {
    bad(1, `has more than ${STUDIO_DATASET_BULK_ROW_LIMIT} rows; send them in several requests`);
  }
  if (errors.length > 0) {
    const total = errors.length;
    throw new StudioProtocolError("invalid_rows", `${total} ${total === 1 ? "line is" : "lines are"} not usable rows; nothing was added`, 422,
      { errors: errors.slice(0, STUDIO_DATASET_BULK_ERROR_LIMIT), total });
  }
  return rows;
}

function bulkRow(value: Record<string, unknown>, bad: (reason: string) => void): StudioDatasetBulkRow | undefined {
  if (Object.keys(value).some((key) => !BULK_FIELDS.includes(key))) { bad(`takes only ${BULK_FIELDS.join(", ")}`); return undefined; }
  if (!Object.hasOwn(value, "input")) { bad("has no input"); return undefined; }
  if (Object.hasOwn(value, "output") && Object.hasOwn(value, "reference")) { bad("gives both output and reference"); return undefined; }
  if (Object.hasOwn(value, "split") && (typeof value.split !== "string" || !STUDIO_DATASET_SPLIT_PATTERN.test(value.split))) {
    bad("split is not a split name (1 to 64 letters, digits or . _ : -)"); return undefined;
  }
  const output = Object.hasOwn(value, "output") ? value.output : Object.hasOwn(value, "reference") ? value.reference : undefined;
  return {
    input: value.input as JsonValue, ...(output === undefined || output === null ? {} : { output: output as JsonValue }),
    ...(typeof value.split === "string" ? { split: value.split } : {})
  };
}

/** CSV (RFC 4180: quoted cells, doubled quotes, line breaks inside quotes, CR/LF/CRLF) as records with the line each starts on. */
function csvRecords(text: string, bad: (line: number, reason: string) => void): Array<{ readonly line: number; readonly cells: string[] }> {
  const records: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false, afterQuote = false, badTrailing = false, line = 1, start = 1, atCell = true;
  const endCell = () => { cells.push(cell); cell = ""; quoted = false; afterQuote = false; badTrailing = false; atCell = true; };
  const endRecord = () => { endCell(); records.push({ line: start, cells }); cells = []; start = line; };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (quoted) {
      if (afterQuote) {
        if (!badTrailing && char === '"') { cell += '"'; afterQuote = false; }
        else if (char === ",") endCell();
        else if (char === "\r") { if (text[at + 1] === "\n") at += 1; line += 1; endRecord(); }
        else if (char === "\n") { line += 1; endRecord(); }
        else if (!badTrailing) { bad(start, "has text after a closing quote"); badTrailing = true; }
      } else if (char === '"') {
        afterQuote = true;
      } else if (char === "\r") {
        if (text[at + 1] === "\n") { cell += "\r\n"; at += 1; } else { cell += "\r"; }
        line += 1;
      } else {
        if (char === "\n") line += 1;
        cell += char;
      }
    } else if (char === '"' && atCell && cell === "") { quoted = true; atCell = false; }
    else if (char === ",") endCell();
    else if (char === "\r") { if (text[at + 1] === "\n") at += 1; line += 1; endRecord(); }
    else if (char === "\n") { line += 1; endRecord(); }
    else { cell += char; atCell = false; }
  }
  if (quoted && !afterQuote) bad(start, "a quoted cell is not closed");
  else if (quoted || cell !== "" || cells.length > 0) endRecord();
  return records;
}

/** A dataset file Studio cannot read as rows: 409, naming the file's line. */
export function invalidDatasetFile(dataset: string, line: number, message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_dataset", `${dataset}.jsonl line ${line}: ${message}`, 409, { dataset, line });
}

function parseSource(value: unknown, fail: (message: string) => StudioProtocolError): StudioDatasetRowSource {
  if (!isJsonObject(value)) throw fail("source must be { runId, nodeId, superstep, entryId }");
  const extra = Object.keys(value).find((key) => !SOURCE_KEYS.includes(key));
  if (extra !== undefined) throw fail(`source.${extra} is not a source field`);
  if (!text(value.runId) || !text(value.nodeId) || !superstep(value.superstep)) throw fail("source needs runId, nodeId and superstep");
  if (value.entryId !== undefined && value.entryId !== null && !text(value.entryId)) throw fail("source.entryId must be an entry id or null");
  return { runId: value.runId, nodeId: value.nodeId, superstep: value.superstep, entryId: typeof value.entryId === "string" ? value.entryId : null };
}

function only(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw badRequest(`${what} takes only ${allowed.join(", ")}, not ${extra.join(", ")}`, { field: extra[0] });
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;
const superstep = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const badRequest = (message: string, details?: Record<string, unknown>) => new StudioProtocolError("invalid_request", message, 400, details);
