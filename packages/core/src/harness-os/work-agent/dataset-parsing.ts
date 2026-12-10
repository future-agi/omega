// Phase 12C.2 — Flagship Work Agent — bounded dataset parsing for reconciliation.
//
// The reconciliation receipt (`./reconciliation.ts`) executes its checks against the ACTUAL bytes of the
// stored datasets, so it needs to turn those bytes into rows. This file owns that one concern — an
// injectable `ReconciliationExecutor` whose default parses CSV and JSONL (honest and bounded: it handles
// RFC-style double-quoted CSV fields, and it REFUSES an unknown format with a typed `DatasetParseError`
// rather than pretending). A deployment that needs a heavier parser (a sandboxed pandas job over a large
// file) supplies its own executor — the same "injectable, default is real" seam the command oracle uses.

/** A parsed cell value. CSV yields strings; JSONL preserves JSON scalar types. */
export type DatasetValue = string | number | boolean | null;

/** One parsed row: a column-name → value record. */
export type DatasetRow = Readonly<Record<string, DatasetValue>>;

/** The dataset formats the built-in executor can parse. */
export type DatasetFormat = "csv" | "jsonl";

/** Why a dataset could not be parsed (surfaced by `reconcile` as a typed refusal, never a silent pass). */
export type DatasetParseErrorCode = "unsupported_format" | "unparseable";

export class DatasetParseError extends Error {
  readonly code: DatasetParseErrorCode;
  readonly detail?: unknown;
  constructor(code: DatasetParseErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "DatasetParseError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** Narrowing guard for {@link DatasetParseError}. */
export function isDatasetParseError(value: unknown, code?: DatasetParseErrorCode): value is DatasetParseError {
  return value instanceof DatasetParseError && (code === undefined || value.code === code);
}

/** Parses a stored dataset's raw bytes into rows. Injectable so a deployment can bring a heavier parser. */
export interface ReconciliationExecutor {
  /** Parse `bytes` for the declared `format`. Throws {@link DatasetParseError} on an unknown/broken input. */
  parse(bytes: Uint8Array, format: DatasetFormat): readonly DatasetRow[];
}

/**
 * The built-in in-process executor: parses CSV (with double-quoted fields) and JSONL bounded in memory.
 * An unknown format is `unsupported_format`; malformed bytes are `unparseable` — both fail closed.
 */
export function createInProcessReconciliationExecutor(): ReconciliationExecutor {
  return {
    parse(bytes: Uint8Array, format: DatasetFormat): readonly DatasetRow[] {
      const text = Buffer.from(bytes).toString("utf8");
      if (format === "csv") return parseCsv(text);
      if (format === "jsonl") return parseJsonl(text);
      throw new DatasetParseError("unsupported_format", `unsupported dataset format: ${String(format)}`, { format });
    }
  };
}

/** Parse JSONL: one JSON object per non-empty line. A non-object line or bad JSON is `unparseable`. */
function parseJsonl(text: string): readonly DatasetRow[] {
  const rows: DatasetRow[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new DatasetParseError("unparseable", `JSONL line ${i + 1} is not valid JSON`, { line: i + 1, error: String(error) });
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new DatasetParseError("unparseable", `JSONL line ${i + 1} is not a JSON object`, { line: i + 1 });
    }
    const row: Record<string, DatasetValue> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      row[key] = coerceScalar(value);
    }
    rows.push(row);
  }
  return rows;
}

/** Coerce a JSON value to a scalar; objects/arrays are stringified so a row is always flat. */
function coerceScalar(value: unknown): DatasetValue {
  if (value === null) return null;
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return value as DatasetValue;
  return JSON.stringify(value);
}

/**
 * Parse CSV with a small RFC-4180-style scanner: the first non-empty line is the header, fields may be
 * double-quoted (allowing embedded commas, quotes as `""`, and newlines), and each data row maps header
 * → cell. A row with a different column count than the header is `unparseable` (fail closed, not padded).
 */
function parseCsv(text: string): readonly DatasetRow[] {
  const records = scanCsvRecords(text);
  if (records.length === 0) return [];
  const header = records[0]!;
  const rows: DatasetRow[] = [];
  for (let i = 1; i < records.length; i += 1) {
    const cells = records[i]!;
    if (cells.length === 1 && cells[0] === "") continue; // trailing blank line
    if (cells.length !== header.length) {
      throw new DatasetParseError("unparseable", `CSV row ${i + 1} has ${cells.length} cells, expected ${header.length}`, {
        row: i + 1
      });
    }
    const row: Record<string, DatasetValue> = {};
    for (let c = 0; c < header.length; c += 1) row[header[c]!] = cells[c]!;
    rows.push(row);
  }
  return rows;
}

/** Scan CSV text into records of raw string cells, honoring double-quoted fields. */
function scanCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let started = false;
  const pushField = (): void => {
    record.push(field);
    field = "";
  };
  const pushRecord = (): void => {
    pushField();
    records.push(record);
    record = [];
    started = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    started = true;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      pushField();
    } else if (ch === "\n") {
      pushRecord();
    } else if (ch === "\r") {
      // swallow; the following \n (if any) ends the record
    } else {
      field += ch;
    }
  }
  if (started || field.length > 0 || record.length > 0) pushRecord();
  return records;
}
