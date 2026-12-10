/**
 * `omega datasets import <name> --from <file.jsonl|file.json|file.csv>`: load a file of examples into a Studio dataset,
 * one row at a time, through addDatasetRow (POST /studio/v1/datasets/{name}/rows with { input, output?, split? }). A .json
 * file is read only with --format langsmith (datasets-langsmith.ts). Each row's Idempotency-Key comes from the dataset
 * name, the file's sha256 (and for a CSV the chosen columns, for --format langsmith the format and --keep-input-object), the --new-import id
 * when there is one, and the row number, so running the same import again after a failure sends the same keys: within
 * 24 hours the server answers the rows it already added as replays and adds nothing twice. Studio keeps a write key for
 * 24 hours only (packages/studio/src/idempotency/write-keys.ts, "Keys expire after 24 hours"; the TTL is
 * STUDIO_IDEMPOTENCY_TTL_MS in packages/studio/src/threads/idempotency.ts), so a later re-run adds every row again.
 * Deleting a dataset or a row keeps its keys, so after any replay the dataset is read back to check the replayed rows
 * are still there. The whole file and every option are checked before the token is read or any request is made.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { bearerMask, BearerKeyCollision } from "./bearer-spellings.js";
import { cutForDisplay } from "./display-cut.js";
import { ownField, regExpExec, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { studioConnection, StudioUsageError as UsageError } from "./studio-connection.js";
import { readStudioResponse, StudioReplyError } from "./studio-response.js";
import {
  decideLangsmithMapping, emptyNotCarried, jsonErrorReason, jsonErrorSpot, langsmithImportLines, LangsmithJsonError, langsmithJson, langsmithLines, langsmithRowValues, LangsmithRefusal, parseLangsmithArray, readLangsmithExample,
  type LangsmithExample, type LangsmithMapping, type NotCarried
} from "./datasets-langsmith.js";

export interface DatasetsImportIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }
export const DATASETS_IMPORT_USAGE =
  "omega datasets import <name> --from <file.jsonl|file.json|file.csv> [--input-keys <a,b>] [--expected-keys <c,d>] [--format langsmith [--keep-input-object]] [--new-import [<id>]] [--dry-run] [--json] [--server <url> --token-file <path>] [--timeout <s>]";
// 24 hours: Studio's write keys expire then (packages/studio/src/idempotency/write-keys.ts; STUDIO_IDEMPOTENCY_TTL_MS in
// packages/studio/src/threads/idempotency.ts).
export const DATASETS_IMPORT_HELP =
  "Import: re-running the same `omega datasets import` within 24 hours is safe: each row's Idempotency-Key is derived from the dataset name, the file's sha256 (for a CSV also the chosen columns; with --format langsmith also the format and whether --keep-input-object is set) and the row number, so rows already added are replayed by the server, never added twice. Studio forgets a key after 24 hours, so a later re-run adds every row again, and editing the file changes every row's key. After a replay the dataset is read back; replayed rows that are no longer there (deleted since) end the import with exit 1. --new-import mixes a new random id into every row's key, to send the file again (for example after its rows were deleted); it prints the id, and a resume of that import passes --new-import <id>. --format langsmith reads a LangSmith dataset export (a .jsonl file of examples, or a .json file holding one array): inputs and outputs become the row's input and expected output, decided per file: when every example's inputs has exactly one key, the same one, each input is that key's value, otherwise every input is the whole object (--keep-input-object always keeps the object); outputs follow the same rule over the examples that have outputs, and null, missing or {} outputs mean no expected output. The row's split is the first split (split, then splits, then metadata.dataset_split); further splits are counted as not carried, and LangSmith's default split base is sent as no split and counted. Fields a Studio row cannot hold (metadata keys other than dataset_split, id, created_at, source_run_id and any other field) are named with a count of examples, never a value, at most 20 names. The import prints the mapping it chose.";

// The server's limits: a dataset name (studio-protocol dataset.ts), a request body (Studio's default 200000 bytes) and
// 10000 rows a dataset. The file is capped at 50 MiB.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
// A --new-import id: 16 hex digits, a dot, 16 hex digits. The dot is not allowed in a dataset name, so the word after
// --new-import is its id exactly when it cannot be the dataset name.
const NEW_IMPORT_ID = /^[0-9a-f]{16}\.[0-9a-f]{16}(?![\s\S])/;
const MAX_FILE_BYTES = 50 * 1024 * 1024, MAX_ROWS = 10_000, MAX_BODY_BYTES = 200_000, PROGRESS_EVERY = 100, PROTOCOL = "studio-datasets/1";
const VALUE_OPTIONS = ["--from", "--input-keys", "--expected-keys", "--format", "--server", "--token-file", "--timeout"], SWITCHES = ["--dry-run", "--json", "--keep-input-object"];
// The codes Studio sends for a dataset row write: ROW_CODES in datasets-command.ts (not imported from there, because that
// module reads this one's usage while it loads).
const IMPORT_CODES = ["dataset_not_found", "invalid_dataset", "invalid_request", "not_found", "body_too_large", "unauthorized", "invalid_token", "origin_forbidden",
  "host_forbidden", "idempotency_conflict", "idempotency_in_flight", "payload_too_large"];

class RemoteError extends Error { constructor(readonly code: string, message: string) { super(message); } }
/**
 * The --from file cannot be read or parsed: exit 2 like any usage error, but its message starts with the file's path
 * (or "cannot read --from <path>") and is printed whole after "error: ", with no machine code in front.
 */
class FileRefusal extends UsageError {}
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function plural(count: number, one: string, many: string): string { return `${count} ${count === 1 ? one : many}`; }
function jsonLine(value: unknown): string {
  return `${regExpReplace(JSON.stringify(value), /[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

/** A prepared row: its number in the file and the request body to send. */
interface ImportRow { readonly number: number; readonly body: string }

/** `where` names the row in a refusal: "row N", or for a LangSmith export the "line N" or "element N" its other refusals use. */
function rowBody(number: number, input: unknown, output: { readonly value: unknown } | undefined, split?: string, where = `row ${number}`): ImportRow {
  const body = JSON.stringify({ input, ...(output === undefined ? {} : { output: output.value }), ...(split === undefined ? {} : { split }) });
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new UsageError(`${where} makes a request body over the server's ${MAX_BODY_BYTES.toLocaleString("en-US")} bytes.`);
  return { number, body };
}

/** Why the --from file could not be read, from the file system's error code alone. */
function readFailure(error: unknown): string {
  const code = field(error, "code");
  if (code === "ENOENT" || code === "ENOTDIR") return "no such file";
  if (code === "EISDIR") return "not a regular file";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  return "the file could not be read";
}
function unreadable(path: string, reason: string): FileRefusal { return new FileRefusal(`cannot read --from ${path}: ${reason}`); }

/**
 * A JSON parse failure in the --from file (UX walk 2): the path, "row N" or "line N" (JSONL) or the line JSON.parse
 * names (a .json file), why (jsonErrorReason: the parser's own reason only when it is on a fixed list, never JSON.parse's
 * message as it is, which can quote the file's text) and the column where JSON.parse names a position, that nothing was
 * sent, and what to do.
 */
function notJson(path: string, where: string | undefined, spot: { readonly line: number; readonly column: number } | undefined, reason: string | undefined): FileRefusal {
  const place = where ?? (spot === undefined ? undefined : `line ${spot.line}`);
  const why = [reason, spot === undefined ? undefined : `at column ${spot.column}`].filter((part) => part !== undefined).join(" ");
  const fix = place === undefined ? "Fix the file, then check it with --dry-run." : "Fix that line, then check the whole file with --dry-run.";
  return new FileRefusal(`${path}${place === undefined ? "" : ` ${place}`} is not valid JSON${why === "" ? "" : ` (${why})`}. Nothing was sent. ${fix}`);
}

function jsonlRow(path: string, number: number, line: string): ImportRow {
  if (line.trim() === "") throw new UsageError(`row ${number} is blank; a JSONL file has one object per line.`);
  let value: unknown;
  try { value = JSON.parse(line); } catch (error) { throw notJson(path, `row ${number}`, jsonErrorSpot(line, error), jsonErrorReason(error)); }
  if (!object(value)) throw new UsageError(`row ${number} is not a JSON object with "input" and optional "expected".`);
  for (const key of Object.keys(value)) {
    if (key !== "input" && key !== "expected") throw new UsageError(`row ${number} has an unknown field; a row has "input" and optional "expected" only.`);
  }
  if (!Object.hasOwn(value, "input")) throw new UsageError(`row ${number} has no "input".`);
  return rowBody(number, field(value, "input"), Object.hasOwn(value, "expected") ? { value: field(value, "expected") } : undefined);
}

/** An RFC 4180 reader that takes text in chunks and hands each completed record to `onRecord` (a record is its fields). */
function csvReader(onRecord: (fields: string[]) => void, where: () => string) {
  let fields: string[] = [], text = "", quoted = false, afterQuote = false, started = false, pendingCr = false;
  const endField = () => { fields.push(text); text = ""; quoted = false; afterQuote = false; started = false; };
  const endRecord = () => { endField(); const done = fields; fields = []; onRecord(done); };
  const feed = (chunk: string) => {
    for (const ch of chunk) {
      if (pendingCr) { pendingCr = false; if (ch === "\n") continue; }
      if (quoted) {
        if (afterQuote) {
          if (ch === "\"") { text += "\""; afterQuote = false; continue; }
          quoted = false; afterQuote = false;
          if (ch === ",") { endField(); continue; }
          if (ch === "\n" || ch === "\r") { if (ch === "\r") pendingCr = true; endRecord(); continue; }
          throw new UsageError(`${where()} has text after a closing quote.`);
        }
        if (ch === "\"") afterQuote = true; else text += ch;
        continue;
      }
      if (ch === ",") { endField(); continue; }
      if (ch === "\n" || ch === "\r") { if (ch === "\r") pendingCr = true; endRecord(); continue; }
      if (ch === "\"" && !started) { quoted = true; started = true; continue; }
      if (ch === "\"") throw new UsageError(`${where()} has a quote inside an unquoted field.`);
      started = true; text += ch;
    }
  };
  const finish = () => {
    if (quoted && !afterQuote) throw new UsageError(`${where()} ends the file inside a quoted field (an unterminated quote).`);
    if (quoted || started || text !== "" || fields.length > 0) endRecord();
  };
  return { feed, finish };
}

interface LangsmithMode { readonly keepInputObject: boolean; readonly array: boolean }
/**
 * A LangSmith import's per-file mapping and what its rows cannot hold, and the row numbers (in file order) of the
 * examples with no outputs: kept beside the mapping, which --json prints as it is.
 */
interface LangsmithSummary { readonly mapping: LangsmithMapping; readonly notCarried: NotCarried; readonly noOutputRows: readonly number[] }
interface ParsedFile { readonly sha256: string; readonly rows: ImportRow[]; readonly langsmith: LangsmithSummary | undefined; readonly preview: unknown[] }

/** The most rows --dry-run shows mapped, and the most characters of one value a preview line shows. */
const PREVIEW_ROWS = 3, PREVIEW_VALUE = 100;

/** One --dry-run preview row as a person reads it: `row N  input <json>  output <json>|no output  split <name>`. */
function previewLine(number: number, body: unknown): string {
  const shown = (value: unknown) => cutForDisplay(JSON.stringify(value) ?? "null", PREVIEW_VALUE, "…");
  const split = field(body, "split");
  return [
    `row ${number}`,
    `input ${shown(field(body, "input"))}`,
    object(body) && Object.hasOwn(body, "output") ? `output ${shown(field(body, "output"))}` : "no output",
    ...(typeof split === "string" ? [`split ${split}`] : [])
  ].join("  ");
}

/** Reads the file in chunks (never more than 50 MiB), hashing it and preparing every row. Throws a UsageError naming the row. */
async function readImportFile(path: string, csv: boolean, inputKeys: string[], expectedKeys: string[], langsmith?: LangsmithMode): Promise<ParsedFile> {
  let info;
  try { info = await stat(path); } catch (error) { throw unreadable(path, readFailure(error)); }
  if (!info.isFile()) throw unreadable(path, "not a regular file");
  requireValue(info.size <= MAX_FILE_BYTES, "The --from file is over 50 MiB.");
  const rows: ImportRow[] = [], hash = createHash("sha256"), preview: unknown[] = [];
  const notCarried = emptyNotCarried(), examples: LangsmithExample[] = [];
  let whole = "", summary: LangsmithSummary | undefined;
  let header: string[] | undefined, records = 0;
  const add = (row: ImportRow) => {
    requireValue(rows.length < MAX_ROWS, `The file has more than ${MAX_ROWS.toLocaleString("en-US")} rows.`);
    rows.push(row);
  };
  const reader = csvReader((fields) => {
    if (header === undefined) {
      header = fields;
      requireValue(header.every((name) => name !== "") && new Set(header).size === header.length, "the CSV header names every column once, and none is empty.");
      for (const key of [...inputKeys, ...expectedKeys]) requireValue(header.includes(key), `--input-keys and --expected-keys name columns of the CSV header; "${printable(key)}" is not one.`);
      return;
    }
    records++;
    requireValue(fields.length === header.length, `row ${records} has ${fields.length} fields; the header has ${header.length}.`);
    const pick = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, fields[header!.indexOf(key)]!]));
    add(rowBody(records, pick(inputKeys), { value: pick(expectedKeys) }));
  }, () => header === undefined ? "the CSV header" : `row ${records + 1}`);
  // A LangSmith example is checked as it is read; its row is built once the whole file is read, because the unwrap of
  // inputs and outputs is decided over every example (langsmithRows below). The row request is the same as any other.
  const collect = (where: string, value: unknown) => {
    requireValue(examples.length < MAX_ROWS, `The file has more than ${MAX_ROWS.toLocaleString("en-US")} rows.`);
    examples.push(readLangsmithExample(where, value, notCarried));
  };
  const langsmithRows = (keepInputObject: boolean): LangsmithSummary => {
    const mapping = decideLangsmithMapping(examples, keepInputObject);
    const noOutputRows: number[] = [];
    examples.forEach((example, index) => {
      const values = langsmithRowValues(example, mapping);
      const row = rowBody(index + 1, values.input, values.output, values.split, example.where);
      if (preview.length < PREVIEW_ROWS) preview.push(JSON.parse(row.body));
      if (example.outputs === undefined) noOutputRows.push(index + 1);
      add(row);
    });
    return { mapping, notCarried, noOutputRows };
  };
  const onLine = (number: number, text: string): void => {
    if (langsmith === undefined) { add(jsonlRow(path, number, text)); return; }
    if (text.trim() === "") throw new UsageError(`line ${number} is blank; a JSONL file has one example per line.`);
    let value: unknown;
    try { value = JSON.parse(text); } catch (error) { throw notJson(path, `line ${number}`, jsonErrorSpot(text, error), jsonErrorReason(error)); }
    collect(`line ${number}`, value);
  };
  const decoder = new StringDecoder("utf8");
  let carry = "", lineNumber = 0, size = 0, first = true;
  const lines = (text: string, last: boolean) => {
    const parts = splitLiteral(carry + text, "\n");
    carry = parts.pop() ?? "";
    for (const part of parts) onLine(++lineNumber, regExpReplace(part, /\r$/, ""));
    if (last && carry !== "") { onLine(++lineNumber, regExpReplace(carry, /\r$/, "")); carry = ""; }
  };
  const take = (text: string, last: boolean) => {
    let value = text;
    if (first && value !== "") { first = false; if (value.startsWith("\uFEFF")) value = value.slice(1); }
    if (csv) reader.feed(value); else if (langsmith?.array === true) whole += value; else lines(value, last);
  };
  try {
    for await (const chunk of createReadStream(path)) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      requireValue(size <= MAX_FILE_BYTES, "The --from file is over 50 MiB.");
      hash.update(buffer); take(decoder.write(buffer), false);
    }
    take(decoder.end(), true);
    if (langsmith?.array === true) parseLangsmithArray(whole).forEach((example, index) => collect(`element ${index + 1}`, example));
    if (langsmith !== undefined) summary = langsmithRows(langsmith.keepInputObject);
    if (csv) { reader.finish(); requireValue(header !== undefined, "The CSV has no header row."); }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (error instanceof LangsmithJsonError) throw notJson(path, undefined, error.spot, error.reason);
    if (error instanceof LangsmithRefusal) throw new UsageError(error.message);
    throw unreadable(path, readFailure(error));
  }
  requireValue(rows.length > 0, "The file has no rows to import.");
  return { sha256: hash.digest("hex"), rows, langsmith: summary, preview };
}

/**
 * One argument of the printed resume command, as a POSIX shell reads it back: bare when it is plain, else single-quoted.
 * A word holding a control, format or separator character (what `printable` would turn into a space) is written as
 * $'...' instead, each such character shown as the \xHH escapes of its UTF-8 bytes, so the line stays one visible line
 * and the shell rebuilds the exact argument. $'...' is read by bash, zsh, ksh and POSIX.1-2024 sh; \xHH rather than \u,
 * because bash before 4.2 (macOS /bin/bash is 3.2) has no \u.
 */
export function shellWord(word: string): string {
  if (regExpTest(/^[A-Za-z0-9_@%+=:,./-]+(?![\s\S])/, word)) return word;
  if (!regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, word)) return `'${regExpReplace(word, /'/g, "'\\''")}'`;
  return `$'${regExpReplace(word, /[\\'\p{C}\p{Zl}\p{Zp}]/gu, (ch) => ch === "\\" || ch === "'" ? `\\${ch}`
    : [...Buffer.from(ch, "utf8")].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join(""))}'`;
}

/** What a failed row's code means for the next run: fixed text only. `resume` says how the printed command is offered. */
interface NextStep { readonly text: string | undefined; readonly resume: "same" | "after" | "none"; readonly fileChange: boolean }
function nextStep(code: string, status: string | undefined, row: number, dataset: string): NextStep {
  // A transport error, a timeout, an unreadable answer and a 5xx may have kept the row; the keys make a re-run safe.
  if (code === "request_failed" || code === "invalid_response") {
    if (status === undefined || status.startsWith("5")) return { text: undefined, resume: "same", fileChange: false };
    return { text: "next: check that --server is a Studio server and the dataset name is right.", resume: "after", fileChange: false };
  }
  if (status !== undefined && status.startsWith("5")) return { text: undefined, resume: "same", fileChange: false };
  switch (code) {
    case "idempotency_in_flight": return { text: `next: the server is still handling row ${row}; wait a moment.`, resume: "same", fileChange: false };
    case "invalid_request": return { text: `next: the server refused the values of row ${row}; fix that row in the file.`, resume: "after", fileChange: true };
    case "body_too_large": return { text: `next: row ${row} is over this server's request size limit; make that row smaller in the file.`, resume: "after", fileChange: true };
    case "invalid_dataset": return {
      text: `next: ${dataset} is full (10,000 rows at most); send the rows from row ${row} to another dataset. Or a stored line is broken: omega datasets get ${dataset} names it; fix it, then resume.`,
      resume: "after", fileChange: false
    };
    case "unauthorized": return { text: "next: give this server's own token (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile).", resume: "after", fileChange: false };
    case "invalid_token": return { text: "next: give this server's own token, not its sha256 digest (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile).", resume: "after", fileChange: false };
    case "origin_forbidden": case "host_forbidden": return { text: "next: use the server URL that omega dev or omega serve printed.", resume: "after", fileChange: false };
    case "idempotency_conflict": return {
      text: "next: these row keys were used for a different request within the last 24 hours. Run the command again with --new-import to send the file under new keys; rows already saved are then added again.",
      resume: "none", fileChange: false
    };
    case "payload_too_large": return { text: "next: the answer was over 1 MiB; check that --server is a Studio server.", resume: "after", fileChange: false };
    default: return { text: "next: check that --server is a Studio server and the dataset name is right.", resume: "after", fileChange: false };
  }
}
function keyList(options: ReadonlyMap<string, string>, name: string): string[] {
  const raw = options.get(name);
  if (raw === undefined) return [];
  const keys = splitLiteral(raw, ",");
  requireValue(keys.every((key) => key !== "") && new Set(keys).size === keys.length, `${name} is a comma-separated list of distinct column names.`);
  return keys;
}

/** One GET, never retried, answering 200; a refusal is a StudioReplyError naming only a known code. */
async function getJson(url: URL, token: string, timeoutMs: number): Promise<unknown> {
  let response: Response, answer: unknown;
  try {
    response = await fetch(url, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    answer = await readStudioResponse(response, IMPORT_CODES);
  } catch (error) {
    if (error instanceof StudioReplyError) throw error;
    throw new RemoteError("request_failed", "The request failed, timed out, or returned invalid JSON.");
  }
  if (response.status !== 200) throw new RemoteError("invalid_response", "The server's answer was not a dataset.");
  return answer;
}

/** What the dataset holds now: its row ids and count (getDataset, as `omega datasets get` reads it), or only its count. */
interface HeldRows { readonly ids: ReadonlySet<string> | undefined; readonly rows: number }
async function heldRows(address: URL, api: string, dataset: string, token: string, timeoutMs: number): Promise<HeldRows> {
  const at = (path: string) => { const next = new URL(address); next.pathname = path; next.search = ""; return next; };
  const invalid = () => new RemoteError("invalid_response", "The server's answer was not a dataset.");
  try {
    const answer = await getJson(at(`${api}/datasets/${encodeURIComponent(dataset)}`), token, timeoutMs);
    const rows = field(answer, "rows");
    if (field(answer, "protocol") !== PROTOCOL || field(answer, "name") !== dataset || !Array.isArray(rows)) throw invalid();
    const ids = new Set<string>();
    for (const row of rows) { const id = field(row, "id"); if (typeof id !== "string") throw invalid(); ids.add(id); }
    return { ids, rows: rows.length };
  } catch (error) {
    if (!(error instanceof StudioReplyError)) throw error;
    // No dataset of that name: none of its rows is there.
    if (error.message.startsWith("dataset_not_found (HTTP 404)")) return { ids: new Set(), rows: 0 };
    // Over the 1 MiB answer cap (a dataset of many or large rows): fall back to the list's row count below.
    if (!error.message.startsWith("payload_too_large:")) throw error;
  }
  const listed = await getJson(at(`${api}/datasets`), token, timeoutMs);
  const datasets = field(listed, "datasets");
  if (field(listed, "protocol") !== PROTOCOL || !Array.isArray(datasets)) throw invalid();
  const entry: unknown = datasets.find((item: unknown) => field(item, "name") === dataset);
  if (entry === undefined) return { ids: undefined, rows: 0 };
  const count = field(entry, "rows");
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw invalid();
  return { ids: undefined, rows: count };
}

export async function datasetsImport(args: readonly string[], io: DatasetsImportIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? ownField(io, "stdout") : undefined) ?? ((text: string) => void process.stdout.write(text));
  const stderr = (Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined) ?? ((text: string) => void process.stderr.write(text));
  let redact = (text: string) => text;
  const human = (text: string) => redact(cutForDisplay(printable(redact(text)), 320));
  const out = (text: string) => stdout(redact(text));
  const line = (text: string) => out(`${human(text)}\n`);
  try {
    const options = new Map<string, string>(), positional: string[] = [];
    // Where a bare --new-import stands, so the resume command can carry the id right after it.
    let bareNewImport: number | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      if (arg === "--new-import") {
        requireValue(!options.has(arg), "Unknown or repeated option for omega datasets import: --new-import.");
        const next = Object.hasOwn(args, i + 1) ? args[i + 1]! : undefined;
        // A word that cannot be the dataset name is the id an earlier --new-import printed (or a mistake).
        if (next !== undefined && !next.startsWith("-") && !regExpTest(NAME, next)) {
          requireValue(regExpTest(NEW_IMPORT_ID, next), "--new-import takes no value, or the id an earlier --new-import printed (16 hex digits, a dot, 16 hex digits).");
          options.set(arg, next); i++;
        } else { options.set(arg, ""); bareNewImport = i; }
        continue;
      }
      requireValue((VALUE_OPTIONS.includes(arg) || SWITCHES.includes(arg)) && !options.has(arg), `Unknown or repeated option for omega datasets import: ${printable(arg)}.`);
      const value = SWITCHES.includes(arg) ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    requireValue(positional.length === 1, "omega datasets import takes one dataset name.");
    const target = positional[0]!;
    requireValue(regExpTest(NAME, target), "Invalid dataset name: use 1-64 letters, digits, _ or -, starting with a letter or digit.");
    const from = options.get("--from");
    requireValue(from !== undefined, "omega datasets import needs --from <file.jsonl|file.json|file.csv> (a .json file only with --format langsmith).");
    const lower = from.toLowerCase(), csv = lower.endsWith(".csv");
    const format = options.get("--format");
    requireValue(format === undefined || format === "langsmith", "--format on an import is langsmith.");
    requireValue(format !== undefined || !options.has("--keep-input-object"), "--keep-input-object goes with --format langsmith.");
    if (format === "langsmith") {
      requireValue(!options.has("--input-keys") && !options.has("--expected-keys"), "--format langsmith reads LangSmith's own fields; it cannot be mixed with --input-keys or --expected-keys.");
      requireValue(!csv, "--format langsmith reads a .jsonl file of examples or a .json file holding one array; a CSV is not supported.");
      requireValue(lower.endsWith(".jsonl") || lower.endsWith(".json"), "--from must be a .jsonl or .json file with --format langsmith.");
    } else requireValue(csv || lower.endsWith(".jsonl"), "--from must be a .jsonl or .csv file; a .json file needs --format langsmith.");
    const langsmith: LangsmithMode | undefined = format === "langsmith" ? { keepInputObject: options.has("--keep-input-object"), array: lower.endsWith(".json") } : undefined;
    const inputKeys = keyList(options, "--input-keys"), expectedKeys = keyList(options, "--expected-keys");
    if (langsmith !== undefined) { /* the LangSmith fields are the mapping */ } else if (csv) {
      requireValue(inputKeys.length > 0, "A CSV import needs --input-keys <a,b>: the columns that form each row's input.");
      requireValue(expectedKeys.length > 0, "A CSV import needs --expected-keys <c,d>: the columns that form each row's expected output.");
      requireValue(!inputKeys.some((key) => expectedKeys.includes(key)), "--input-keys and --expected-keys must not name the same column.");
    } else requireValue(!options.has("--input-keys") && !options.has("--expected-keys"), "--input-keys and --expected-keys are for CSV files; a JSONL row has input and expected.");
    const timeoutMs = Math.ceil(Number(options.get("--timeout") ?? "30") * 1000);
    requireValue(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, "Invalid --timeout seconds.");

    // The whole file is read and every row checked before the token is read or anything is sent.
    const parsed = await readImportFile(from, csv, inputKeys, expectedKeys, langsmith);
    const total = parsed.rows.length;
    const summary = parsed.langsmith;
    // The LangSmith lines are bounded (field and key names are cut, at most 20 named), so they are printed whole: the
    // 320-character cut of line() would drop the "+N more" tail.
    const langsmithNotes = () => { if (summary !== undefined) for (const note of langsmithLines(summary.mapping, summary.notCarried)) out(`${redact(printable(redact(note)))}\n`); };
    if (options.has("--dry-run")) {
      if (options.has("--json")) out(jsonLine({ dataset: target, total, dryRun: true, ...(summary === undefined ? {} : { format: "langsmith", preview: parsed.preview, ...langsmithJson(summary.mapping, summary.notCarried) }) }));
      else {
        line(`${target}: ${plural(total, "row", "rows")} checked and valid; dry run, nothing was sent.`);
        if (summary !== undefined) parsed.preview.forEach((body, index) => line(previewLine(index + 1, body)));
        langsmithNotes();
      }
      return 0;
    }
    const { server: raw, readToken } = studioConnection("DATASETS", options);
    let url: URL;
    try { url = new URL(raw); } catch { throw new UsageError("Invalid dataset server URL."); }
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
    requireValue((url.protocol === "https:" || (url.protocol === "http:" && loopback)) && !url.username && !url.password && !raw.includes("?") && !raw.includes("#"),
      "Server must use HTTPS (HTTP only on loopback) without credentials, a query or a fragment.");
    const token = await readToken();
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    const mask = bearerMask(token); redact = mask.redact;
    const base = regExpReplace(url.pathname, /\/+$/, "");
    const api = base.endsWith("/studio/v1") ? base : `${base}/studio/v1`;
    url.pathname = `${api}/datasets/${encodeURIComponent(target)}/rows`;

    // --new-import: a new random id (or the one a resume passes) joins every key, so the file is another import.
    const given = options.get("--new-import");
    const newImport = given === undefined ? undefined : given !== "" ? given : `${randomBytes(8).toString("hex")}.${randomBytes(8).toString("hex")}`;
    const resumeArgs = bareNewImport === undefined || newImport === undefined ? args : [...args.slice(0, bareNewImport + 1), newImport, ...args.slice(bareNewImport + 1)];
    // Every argument goes through shellWord, so the command is printed whole (never cut) with no raw control character.
    const resume = `omega datasets import ${resumeArgs.map(shellWord).join(" ")}`;
    if (given === "") stderr(`${human(`${target}: new import ${newImport}: every row gets a new key. To resume this import, pass --new-import ${newImport}; a failure prints the whole command.`)}\n`);

    // A CSV body also depends on the chosen columns: the same file with other columns is another import, so its keys differ.
    // Without --new-import the key text is exactly what it was before the option existed, so earlier resumes still match.
    // A LangSmith import's body also depends on --keep-input-object, so its keys do too.
    const columns = langsmith !== undefined ? `langsmith\nkeep-input-object ${langsmith.keepInputObject}\n` : csv ? `${inputKeys.join(",")}\n${expectedKeys.join(",")}\n` : "";
    const salt = newImport === undefined ? "" : `new-import ${newImport}\n`;
    let added = 0, replayed = 0;
    const replayedIds: string[] = [];
    for (const row of parsed.rows) {
      try {
        const key = `omega-import-${createHash("sha256").update(`${target}\n${parsed.sha256}\n${columns}${salt}${row.number}`).digest("hex")}`;
        let response: Response, answer: unknown;
        try {
          response = await fetch(url, {
            method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs), body: row.body,
            headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json", "idempotency-key": key }
          });
          answer = await readStudioResponse(response, IMPORT_CODES);
        } catch (error) {
          if (error instanceof StudioReplyError) throw error;
          throw new RemoteError("request_failed", "The request failed, timed out, or returned invalid JSON.");
        }
        const rowsNow = field(answer, "rows"), rowId = field(field(answer, "row"), "id");
        if (response.status !== 201 || field(answer, "protocol") !== PROTOCOL || field(answer, "dataset") !== target || typeof rowId !== "string"
          || typeof rowsNow !== "number" || !Number.isSafeInteger(rowsNow) || rowsNow < 1) throw new RemoteError("invalid_response", "The server's answer was not a dataset row answer.");
        if (response.headers.get("idempotent-replayed") === "true") { replayed++; replayedIds.push(rowId); } else added++;
      } catch (error) {
        const saved = added + replayed;
        const reply = error instanceof StudioReplyError ? error.message : undefined;
        const code = reply !== undefined ? regExpExec(/^[a-z_]+/, reply)?.[0] ?? "request_failed" : error instanceof RemoteError ? error.code : "request_failed";
        const status = reply === undefined ? undefined : regExpExec(/\(HTTP ([0-9]{3})\)/, reply)?.[1];
        const reason = reply ?? (error instanceof RemoteError ? `${error.code}: ${error.message}` : "request failed");
        line(`error: row ${row.number} of ${total} failed (${reason}). ${plural(saved, "row", "rows")} before it ${saved === 1 ? "is" : "are"} saved.`);
        const step = nextStep(code, status, row.number, target);
        if (step.text !== undefined) line(step.text);
        if (step.fileChange) {
          line(saved === 0 ? "Editing the file changes every row's key; nothing was saved, so the edited file imports as new."
            : `Editing the file changes every row's key (each key covers the file's sha256): first remove ${saved === 1 ? "row 1" : `rows 1 to ${saved}`}, already saved, from it, or ${saved === 1 ? "it is" : "they are"} added twice.`);
        }
        // Printed with out(), not line(): bearer-masked but never cut or respaced, so it can be copied as it is.
        if (step.resume === "same") { line("To resume, run the same command again within 24 hours (Studio keeps the row keys that long), so saved rows are replayed, not added twice:"); out(`${resume}\n`); }
        else if (step.resume === "after") { line("After that, resume with:"); out(`${resume}\n`); }
        return 1;
      }
      if ((added + replayed) % PROGRESS_EVERY === 0) stderr(`${human(`${target}: ${added + replayed} of ${total} rows sent`)}\n`);
    }
    // A replay answers from the key alone; deleting the dataset or the row since did not drop the key. Check the replayed
    // rows are still there before reporting success.
    if (replayed > 0) {
      let held: HeldRows;
      try { held = await heldRows(url, api, target, token, timeoutMs); } catch (error) {
        const reason = error instanceof StudioReplyError ? error.message : error instanceof RemoteError ? `${error.code}: ${error.message}` : "request failed";
        line(`error: the rows were sent (${added} added, ${replayed} already imported), but reading ${target} back to check the replayed rows failed (${reason}).`);
        line(`next: check with omega datasets get ${target}; if rows are missing, run the same command with --new-import to send them again.`);
        return 1;
      }
      const ids = held.ids;
      const missing = ids === undefined ? 0 : replayedIds.filter((id) => !ids.has(id)).length;
      const gone = Math.max(missing, added + replayed - held.rows);
      if (gone > 0) {
        line(`error: ${plural(gone, "row was", "rows were")} recorded as already imported within the last 24 hours but ${gone === 1 ? "is" : "are"} not in ${target} (deleted since?); re-run with --new-import to send them again (it sends every row of the file under new keys).`);
        return 1;
      }
    }
    if (options.has("--json")) out(mask.serialized(jsonLine({ dataset: target, added, replayed, total, ...(newImport === undefined ? {} : { newImport }), ...(summary === undefined ? {} : langsmithJson(summary.mapping, summary.notCarried)) })));
    else {
      // A row the server answered from its key (a replay) was imported by an earlier run within 24 hours: skipped here,
      // and said only when there was one (UX walk 2).
      const skipped = replayed > 0 ? `; ${replayed} already imported in the last 24 h ${replayed === 1 ? "was" : "were"} skipped` : "";
      line(`Imported ${plural(added, "row", "rows")} into ${target} (${total} in the file${skipped}${newImport === undefined ? "" : `; new import ${newImport}`}).`);
      if (summary !== undefined) {
        // Bounded like the dry run's lines, so printed whole; then where to see the rows, with the connection flags given.
        for (const note of langsmithImportLines(summary.mapping, summary.notCarried, summary.noOutputRows)) out(`${redact(printable(redact(note)))}\n`);
        const connection = ["--server", "--token-file"].flatMap((flag) => { const value = options.get(flag); return value === undefined ? [] : [flag, value]; });
        // Printed with out(), not line(): every word through shellWord, never cut, so it can be copied as it is.
        out(`See it: omega datasets get ${[target, ...connection].map(shellWord).join(" ")}\n`);
      }
    }
    return 0;
  } catch (error) {
    // A file that cannot be read or parsed: its path first, printed whole (never cut, so the reason after it stays).
    if (error instanceof FileRefusal) { out(`error: ${printable(error.message)}\n`); return 2; }
    const usage = error instanceof UsageError;
    const message = usage || error instanceof BearerKeyCollision ? (error as Error).message : "Dataset import failed.";
    line(`error: ${usage ? "invalid_request" : "request_failed"}: ${message}`);
    return usage ? 2 : 1;
  }
}
