import { cutForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";

export type DatasetsExportFormat = "jsonl" | "csv" | "langsmith";
export const DATASETS_EXPORT_FORMATS: readonly DatasetsExportFormat[] = ["jsonl", "csv", "langsmith"];
/** The most columns (id included) a CSV export writes; a wider dataset is refused before any line is made. */
export const DATASETS_CSV_MAX_COLUMNS = 1000;
/** A dataset whose CSV would have more than DATASETS_CSV_MAX_COLUMNS columns; datasets export reports it as a usage error. */
export class DatasetsCsvTooWide extends Error {}

/**
 * CSV layout of `omega datasets export --format csv`, one line per dataset row:
 *   id, then `input.<key>` for each top-level key of the rows' inputs (union across rows, first seen first),
 *   then `expected.<key>` likewise for the rows' expected output (the stored `output`).
 * An input or expected that is not a plain object makes a single `input` or `expected` column holding its JSON.
 * A string under a key is written raw; any other value is JSON-encoded; a key a row lacks is an empty cell.
 * Cells follow RFC 4180 (CRLF, quote on comma, quote, CR or LF); a cell starting with = + - @ tab or CR gets a leading
 * apostrophe so a spreadsheet does not run it as a formula (so -5 is written as '-5). At most
 * DATASETS_CSV_MAX_COLUMNS columns. The CSV is for spreadsheets: values lose their JSON types, so re-import with JSONL.
 */
function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function cell(text: string): string {
  // Captured regexp methods (own-fields.ts): a later RegExp.prototype.test cannot switch the guard or the quoting off.
  const safe = regExpTest(/^[=+\-@\t\r]/, text) ? `'${text}` : text;
  return regExpTest(/[",\r\n]/, safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
/** The column of each key, in first-seen order, with the key it reads (undefined for a whole-value column). */
function columns(rows: readonly unknown[], side: "input" | "expected"): { name: string; key: string | undefined }[] {
  const seen = new Set<string>(), order: { name: string; key: string | undefined }[] = [];
  for (const row of rows) {
    const value = ownField(row, side === "input" ? "input" : "output");
    const keys: (string | undefined)[] = plain(value) ? Object.keys(value) : [undefined];
    for (const key of keys) {
      const name = key === undefined ? side : `${side}.${key}`;
      if (!seen.has(name)) { seen.add(name); order.push({ name, key }); }
    }
  }
  return order;
}
/** One side's cells for one row, the side read once. */
function cells(side: unknown, columnsOfSide: readonly { key: string | undefined }[]): string[] {
  if (!plain(side)) {
    const whole = JSON.stringify(side) ?? "";
    return columnsOfSide.map(({ key }) => key === undefined ? whole : "");
  }
  const record: Record<string, unknown> = side;
  return columnsOfSide.map(({ key }) => {
    if (key === undefined || !Object.hasOwn(record, key)) return "";
    const item = ownField(record, key);
    return typeof item === "string" ? item : JSON.stringify(item) ?? "";
  });
}
/**
 * Lines of the CSV, header first; each already ends with CRLF. Throws DatasetsCsvTooWide before the header when the
 * dataset needs more than DATASETS_CSV_MAX_COLUMNS columns.
 */
export function* datasetsCsvLines(rows: readonly unknown[]): Generator<string> {
  const input = columns(rows, "input"), expected = columns(rows, "expected");
  const total = 1 + input.length + expected.length;
  if (total > DATASETS_CSV_MAX_COLUMNS) {
    throw new DatasetsCsvTooWide(`This dataset has ${total} columns; CSV export stops at ${DATASETS_CSV_MAX_COLUMNS}. Use --format jsonl.`);
  }
  yield `${["id", ...input.map((c) => c.name), ...expected.map((c) => c.name)].map(cell).join(",")}\r\n`;
  for (const row of rows) {
    const id = ownField(row, "id");
    const line = [typeof id === "string" ? id : "", ...cells(ownField(row, "input"), input), ...cells(ownField(row, "output"), expected)];
    yield `${line.map(cell).join(",")}\r\n`;
  }
}
/** The whole CSV as one string: every line joined (the export writes it in one go, as it does JSONL). */
export function datasetsCsv(rows: readonly unknown[]): string { return [...datasetsCsvLines(rows)].join(""); }

/** The file and the counts of one `--format langsmith` export. */
export interface DatasetsLangsmithExport { text: string; inputWraps: number; outputWraps: number; splitRows: number }
/** One value as a JSON line, shared by the jsonl and langsmith exports and the datasets command's machine output. */
export function jsonLine(value: unknown): string {
  // JSON escapes C0; also escape C1 and Unicode line separators to keep machine output terminal-safe and one line.
  return `${regExpReplace(JSON.stringify(value), /[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}
/**
 * Whether one side (every row's input, or every row's output) is written as the stored objects. `datasets import
 * --format langsmith` (datasets-langsmith.ts) decides per FILE: one and the same single key on every example is
 * unwrapped, and an empty outputs object is no output. So the objects go as-is only when every value is a plain object,
 * not every one has exactly one and the same key, and, for outputs, none is {}; otherwise every row is wrapped.
 */
function writtenAsIs(values: readonly unknown[], outputs: boolean): boolean {
  const keys: string[][] = [];
  for (const value of values) { if (!plain(value)) return false; keys.push(Object.keys(value)); }
  if (outputs && keys.some((names) => names.length === 0)) return false;
  const first = keys.length > 0 && keys[0]!.length === 1 ? keys[0]![0] : undefined;
  return first === undefined || !keys.every((names) => names.length === 1 && names[0] === first);
}
/** The most characters of a key name the export note shows. */
const NOTE_KEY = 64;
/**
 * Why one side was wrapped (writtenAsIs said no), in words for the export note; undefined when it went as-is or no row
 * was wrapped (every output null). The checks follow writtenAsIs: a value that is not an object (a null output is no
 * output, written as null), then an empty outputs object, then one and the same key on every row.
 */
function wrapReason(values: readonly unknown[], outputs: boolean): string | undefined {
  if (writtenAsIs(values, outputs)) return undefined;
  const given: readonly unknown[] = outputs ? values.filter((value) => value !== null && value !== undefined) : values;
  if (given.length === 0) return undefined;
  const objects = given.filter(plain);
  if (objects.length === 0) return "the stored values are not objects";
  if (objects.length < given.length) return "rows had different shapes";
  if (given.length < values.length) return "some rows have no output";
  if (objects.some((value) => Object.keys(value).length === 0)) return "some outputs are {}";
  const key = Object.keys(objects[0]!)[0] ?? "";
  return `every row has the one key "${cutForDisplay(key, NOTE_KEY, "…")}"`;
}
/**
 * The one note `datasets export --format langsmith` prints after its summary when it wrapped inputs or outputs: which
 * side was written as {"input": …} or {"output": …}, why, and that the import reads the values back as stored.
 * Undefined when nothing was wrapped. The file itself is datasetsLangsmith's: this only explains it.
 */
export function datasetsLangsmithNote(rows: readonly unknown[]): string | undefined {
  const inputs = wrapReason(rows.map((row) => ownField(row, "input")), false);
  const outputs = wrapReason(rows.map((row) => ownField(row, "output")), true);
  if (inputs === undefined && outputs === undefined) return undefined;
  const what = inputs !== undefined && outputs !== undefined
    ? inputs === outputs ? `inputs written as {"input": …} and outputs as {"output": …} (${inputs})` : `inputs written as {"input": …} (${inputs}) and outputs as {"output": …} (${outputs})`
    : inputs !== undefined ? `inputs written as {"input": …} (${inputs})` : `outputs written as {"output": …} (${outputs})`;
  return `note: ${what}; import --format langsmith reads them back as stored.`;
}
/**
 * LangSmith layout of `omega datasets export --format langsmith`: one JSON object per row, in the order read, that
 * LangSmith's client.create_examples takes as {inputs, outputs, split, metadata}. Inputs and outputs are each decided
 * per file (writtenAsIs):
 *   inputs   AS-IS: the row's `input`; WRAPPED: {"input": <value>} on every row
 *   outputs  AS-IS: the row's `output`; WRAPPED: {"output": <value>} on every row, null when the row has no output
 *   split    the row's `split` as stored, the key left out when the row has none (LangSmith treats `base` as its
 *            default split, so the import maps it to no split)
 *   metadata {"omega": {"dataset": <name>, "rowId": <row id>, "source"?: <row source>, "createdAt"?: <row createdAt>}},
 *            source and createdAt only when the row has them (not null).
 * `datasets import --format langsmith` reads each row's input, expected output and split back as stored, `base` aside
 * (with --keep-input-object a wrapped input stays {"input": <value>}; metadata.omega is not carried).
 */
export function datasetsLangsmith(dataset: string, rows: readonly unknown[]): DatasetsLangsmithExport {
  let text = "", inputWraps = 0, outputWraps = 0, splitRows = 0;
  const inputsAsIs = writtenAsIs(rows.map((row) => ownField(row, "input")), false);
  const outputsAsIs = writtenAsIs(rows.map((row) => ownField(row, "output")), true);
  for (const row of rows) {
    const input = ownField(row, "input"), output = ownField(row, "output"), split = ownField(row, "split");
    const source = ownField(row, "source"), createdAt = ownField(row, "createdAt");
    const omega: Record<string, unknown> = { dataset, rowId: ownField(row, "id") };
    if (source !== null && source !== undefined) omega.source = source;
    if (typeof createdAt === "string") omega.createdAt = createdAt;
    const line: Record<string, unknown> = {};
    if (inputsAsIs) line.inputs = input; else { line.inputs = { input }; inputWraps++; }
    if (output === null || output === undefined) line.outputs = null;
    else if (outputsAsIs) line.outputs = output; else { line.outputs = { output }; outputWraps++; }
    if (typeof split === "string") { line.split = split; splitRows++; }
    line.metadata = { omega };
    text += jsonLine(line);
  }
  return { text, inputWraps, outputWraps, splitRows };
}
