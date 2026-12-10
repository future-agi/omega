import { readStudioResponse, StudioReplyError } from "./studio-response.js";
import { bearerMask, BearerKeyCollision } from "./bearer-spellings.js";
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { ownField, regExpExec, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { cutForDisplay } from "./display-cut.js";
import { DATASETS_IMPORT_HELP, DATASETS_IMPORT_USAGE, datasetsImport, shellWord } from "./datasets-import.js";
import { DATASETS_EXPORT_FORMATS, datasetsCsv, DatasetsCsvTooWide, datasetsLangsmith, datasetsLangsmithNote, jsonLine } from "./datasets-export-format.js";
import { studioConnection, StudioUsageError as UsageError } from "./studio-connection.js";

export interface DatasetsCommandIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }
export const DATASETS_COMMAND_USAGE = [
  "omega datasets list [--json] [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets get <name> [--json] [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets export <name> --out <new file> [--format jsonl|csv|langsmith] [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets delete <name> --yes [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets rows add <name> --input <json|@file> [--expected <json|@file>] [--idempotency-key <key>] [--json] [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets rows update <name> <rowId> [--input <json|@file>] [--expected <json|@file>] [--json] [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets rows rm <name> <rowId> --yes [--json] [--server <url> --token-file <path>] [--timeout <s>]",
  "omega datasets rows add-run <name> <runId> --node <nodeId> [--superstep <n>] [--dry-run] [--idempotency-key <key>] [--json] [--server <url> --token-file <path>] [--timeout <s>]",
  DATASETS_IMPORT_USAGE
];
// studio-protocol/src/dataset.ts:16; absolute end also rejects a trailing newline.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const PROTOCOL = "studio-datasets/1";
class RemoteError extends Error { constructor(readonly code: string, message: string) { super(message); } }
/** The export's --out names a file (or directory, or link) that is already there: exit 2, its path and the fix printed. */
class DestinationExists extends Error {}
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
// ownField also reads non-Object prototypes; a reply field must be the object's own property.
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function count(value: unknown): boolean { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function nullableText(value: unknown): boolean { return value === null || typeof value === "string"; }
function date(value: unknown): boolean { return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value))); }
function name(value: unknown): value is string { return typeof value === "string" && regExpTest(NAME, value); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function validRow(value: unknown): boolean {
  if (!object(value)) return false;
  const id = field(value, "id"), source = field(value, "source");
  if (typeof id !== "string" || !regExpTest(/^[A-Za-z0-9_.:-]{1,128}(?![\s\S])/, id)
    || !Object.hasOwn(value, "input") || !Object.hasOwn(value, "output") || !date(field(value, "createdAt"))) return false;
  return source === null || (object(source) && typeof field(source, "runId") === "string" && field(source, "runId") !== ""
    && typeof field(source, "nodeId") === "string" && field(source, "nodeId") !== "" && count(field(source, "superstep")) && nullableText(field(source, "entryId")));
}
function finiteJson(value: unknown): boolean {
  return typeof value === "number" ? Number.isFinite(value) : Array.isArray(value) ? value.every(finiteJson)
    : object(value) ? Object.keys(value).every((key) => finiteJson(ownField(value, key))) : true;
}
function validate(answer: unknown, action: string, target: string | undefined): void {
  let valid = finiteJson(answer) && field(answer, "protocol") === PROTOCOL;
  if (action === "list") {
    const datasets = field(answer, "datasets");
    valid &&= nullableText(field(answer, "location")) && Array.isArray(datasets) && datasets.every((item: unknown) => {
      const entries = field(item, "entries");
      return name(field(item, "name")) && count(field(item, "rows")) && date(field(item, "updatedAt"))
        && Array.isArray(entries) && entries.every((entry: unknown) => typeof entry === "string");
    });
  } else if (action === "delete") valid &&= field(answer, "dataset") === target && count(field(answer, "rows"));
  else {
    const rows = field(answer, "rows");
    valid &&= field(answer, "name") === target && nullableText(field(answer, "location")) && Array.isArray(rows)
      && rows.length <= 10000 && rows.every(validRow) && new Set(rows.map((row: unknown) => field(row, "id"))).size === rows.length;
  }
  if (!valid) throw new RemoteError("invalid_dataset", "Invalid dataset response.");
}
async function assertNew(file: string): Promise<void> {
  try { await lstat(file); } catch (error) { if (field(error, "code") === "ENOENT") return; throw error; }
  throw new DestinationExists("Destination already exists.");
}
async function exportFile(file: string, text: string): Promise<void> {
  const temp = join(dirname(file), `.omega-datasets-${randomUUID()}.tmp`);
  let temporary = false;
  try {
    const staging = await open(temp, "wx", 0o600); temporary = true;
    try { await staging.writeFile(text, "utf8"); } finally { await staging.close(); }
    // Publish the complete file atomically without replacing any existing destination.
    await link(temp, file);
  } finally {
    if (temporary) await unlink(temp).catch(() => undefined);
  }
}
async function request(url: URL, method: string, token: string, timeoutMs: number): Promise<unknown> {
  let response: Response, answer: unknown;
  try {
    response = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    answer = await readStudioResponse(response, ["dataset_not_found", "invalid_dataset", "invalid_request", "payload_too_large"]);
  } catch (error) {
    if (error instanceof StudioReplyError) throw error;
    throw new RemoteError("request_failed", "Dataset request failed, timed out, or returned invalid JSON.");
  }
  if (response.status !== 200) throw new RemoteError("request_failed", "Unexpected dataset response status.");
  return answer;
}
/** The Studio server, its timeout and its bound token reader, every option checked before the token is read. */
function studioTarget(options: ReadonlyMap<string, string>): { address: URL; timeoutMs: number; readToken: () => Promise<string> } {
  const { server: raw, readToken } = studioConnection("DATASETS", options);
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError("Invalid dataset server URL."); }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
  requireValue((url.protocol === "https:" || (url.protocol === "http:" && loopback)) && !url.username && !url.password && !raw.includes("?") && !raw.includes("#") && !regExpTest(/^[^/]*\/\/[^/]*@/, raw), "Server must use HTTPS (HTTP only on loopback), without credentials, query or fragment.");
  const timeoutMs = Math.ceil(Number(options.get("--timeout") ?? "30") * 1000);
  requireValue(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, "Invalid --timeout seconds.");
  return { address: url, timeoutMs, readToken };
}
export async function datasetsCommand(args: readonly string[], io: DatasetsCommandIo = {}): Promise<number> {
  const stdout = ownField(io, "stdout") ?? ((text: string) => void process.stdout.write(text));
  let redact = (text: string) => text;
  const human = (text: string) => redact(cutForDisplay(printable(redact(text)), 320));
  const out = (text: string) => stdout(redact(text));
  if (!args.length || args[0] === "help" || args.includes("--help") || args.includes("-h")) {
    out(`${DATASETS_COMMAND_USAGE.join("\n")}\n${ROWS_HELP}\n${DATASETS_IMPORT_HELP}\nUse --server and --token-file together. With neither flag, use OMEGA_DATASETS_SERVER and OMEGA_DATASETS_TOKEN_FILE together, or leave both unset to use the active profile. The profile token is used only with the profile server. Timeout defaults to 30 s. Get shows at most 50 rows; export writes every row as JSONL, or with --format csv as CSV (id, input.<key> and expected.<key> columns, at most 1000; a cell starting with = + - @ tab or CR gets a leading ', so -5 is written as '-5). CSV is for spreadsheets; re-import with JSONL. With --format langsmith each row is a {inputs, outputs, split, metadata} line that LangSmith's client.create_examples uploads as-is. Inputs and outputs are each decided per file: the stored objects are written unchanged when every row's value is an object, not all with one and the same key, and for outputs none is {}; otherwise every row is wrapped as {input: value} or {output: value}, and no expected output is null. datasets import --format langsmith reads each row's input, expected output and split back as stored (with --keep-input-object a wrapped input stays {input: value}; the row id, source and createdAt in metadata.omega are not carried); the split is written as stored, and LangSmith treats base as its default split, so the import maps it to no split.\n`); return 0;
  }
  if (args[0] === "rows") return rowsCommand(args.slice(1), stdout);
  if (args[0] === "import") return datasetsImport(args.slice(1), io);
  // Read by the catch below, to name an --out that is already there.
  let destination: string | undefined;
  try {
    const action = args[0]!;
    requireValue(["list", "get", "export", "delete"].includes(action), "Unknown datasets action.");
    const allowed = ["--server", "--token-file", "--timeout", ...(action === "delete" ? ["--yes"] : action === "export" ? ["--out", "--format"] : ["--json"])];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), "Unknown or repeated option.");
      const value = ["--yes", "--json"].includes(arg) ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    requireValue(positional.length === (action === "list" ? 0 : 1), "Wrong number of arguments.");
    const target = Object.hasOwn(positional, 0) ? positional[0] : undefined;
    requireValue(action === "list" || name(target), "Invalid dataset name: use 1-64 letters, digits, _ or -, starting with a letter or digit.");
    requireValue(action !== "delete" || options.has("--yes"), "Deleting a dataset requires --yes.");
    destination = options.get("--out");
    requireValue(action !== "export" || destination !== undefined, "datasets export needs --out <new file>.");
    const format = options.get("--format") ?? "jsonl";
    requireValue((DATASETS_EXPORT_FORMATS as readonly string[]).includes(format), "--format must be jsonl, csv or langsmith.");
    const { address: url, timeoutMs, readToken } = studioTarget(options);
    if (destination !== undefined) await assertNew(destination);
    const token = await readToken();
    if (token) redact = (text) => splitLiteral(text, token).join("[redacted]");
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    const mask = bearerMask(token); redact = mask.redact;
    const base = regExpReplace(url.pathname, /\/+$/, "");
    const collection = `${base.endsWith("/studio/v1") ? base : `${base}/studio/v1`}/datasets`;
    url.pathname = action === "list" ? collection : `${collection}/${encodeURIComponent(target!)}`;
    const reply = await request(url, action === "delete" ? "DELETE" : "GET", token, timeoutMs);
    validate(reply, action, target);
    // Resolve collisions before even a text header or the first exported row is published.
    const answer = mask.redactValue(reply);
    if (options.has("--json")) out(mask.serialized(jsonLine(answer)));
    else if (action === "list") {
      const datasets = field(answer, "datasets") as unknown[];
      out(datasets.length ? `${datasets.map((item) => human(`${field(item, "name")}  ${field(item, "rows")} rows  updated ${field(item, "updatedAt") ?? "unknown"}`)).join("\n")}\n` : "(no datasets)\n");
    } else if (action === "delete") out(`${human(`Deleted ${target} (${field(answer, "rows")} rows).`)}\n`);
    else {
      const rows = field(answer, "rows") as unknown[];
      if (action === "export") {
        const langsmith = format === "langsmith" ? datasetsLangsmith(target!, rows) : undefined;
        const text = mask.serialized(langsmith ? langsmith.text : format === "csv" ? datasetsCsv(rows) : rows.map((row) => jsonLine(row)).join(""));
        await exportFile(destination!, text);
        if (langsmith) {
          // One summary line, then at most one note saying which side was wrapped and why (datasetsLangsmithNote).
          const noOutput = rows.filter((row) => field(row, "output") === null || field(row, "output") === undefined).length;
          const counts = [...(langsmith.splitRows > 0 ? [`${langsmith.splitRows} with a split`] : []), ...(noOutput > 0 ? [`${noOutput} with no output`] : [])];
          out(`Exported ${rows.length} ${rows.length === 1 ? "row" : "rows"} from ${target!} to ${human(destination!)} (LangSmith JSONL${counts.length > 0 ? `; ${counts.join(", ")}` : ""}).\n`);
          // Bounded (key names are cut to 64 characters), so printed whole like the import's LangSmith lines.
          const note = datasetsLangsmithNote(rows);
          if (note !== undefined) out(`${printable(note)}\n`);
          // What to do with the file (UX walk 2). `<name>` stays a placeholder: importing back into the same dataset
          // would add every row a second time. The path goes through shellWord, so the command can be copied.
          out(`Next: re-import it with omega datasets import <name> --from ${shellWord(destination!)} --format langsmith, or load the file with the LangSmith SDK.\n`);
        } else out(`Exported ${rows.length} rows.\n`);
      } else {
        out(`${human(`${target}: ${rows.length} rows`)}\n`);
        for (let i = 0; i < Math.min(rows.length, 50); i++) out(`${human(jsonLine(rows[i]).trimEnd())}\n`);
        if (rows.length > 50) out(`${rows.length - 50} more rows; use --json or export.\n`);
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof StudioReplyError) { out(`error: ${error.message}\n`); return 1; }
    // An --out that is already there, found before the request or at publication (EEXIST from link): its path and the
    // fix. The export has no option to replace a file, so the fix is another --out.
    if (destination !== undefined && (error instanceof DestinationExists || field(error, "code") === "EEXIST")) {
      out(`error: ${human(destination)} already exists. Nothing was written: export never replaces a file, so give another --out path.\n`);
      return 2;
    }
    // A CSV over the column cap is refused like a usage error: exit 2, nothing written.
    const usage = error instanceof UsageError || error instanceof DatasetsCsvTooWide || field(error, "code") === "EEXIST";
    const message = error instanceof UsageError || error instanceof DatasetsCsvTooWide || error instanceof RemoteError || error instanceof BearerKeyCollision ? error.message : usage ? "Destination already exists." : "Dataset filesystem or output operation failed.";
    out(`error: ${error instanceof RemoteError ? error.code : usage ? "invalid_request" : "request_failed"}: ${human(message)}\n`);
    return usage ? 2 : 1;
  }
}

// `omega datasets rows`: one row at a time, through Studio's row routes (studio-protocol conformance/openapi-datasets.ts:
// addDatasetRow, updateDatasetRow, deleteDatasetRow, previewDatasetRow). A row request is { input, output? } or
// { step: { runId, nodeId, superstep? } } and nothing else, and an update is { input?, output? } naming at least one
// (studio-protocol dataset.ts). Every Studio write honours an optional Idempotency-Key (studio receipts/write-receipts.ts),
// so each add sends one and prints it when the answer is lost; nothing is retried.
const ROWS_HELP = "Rows: --input and --expected take JSON or @file (a regular file of at most 1 MiB); --expected is the row's reference output (null: none). rows add and add-run send one request, never retried, with an Idempotency-Key that is printed when the answer is lost; repeat with --idempotency-key <key> to add the row at most once. add-run keeps the step the preview shows (the node's newest superstep unless --superstep is given); with --dry-run it only shows it.";
const ROW_VERBS = ["add", "update", "rm", "add-run"];
const ROW_ID = /^(?!\.{1,2}(?![\s\S]))[A-Za-z0-9_.:-]{1,128}(?![\s\S])/; // not "." or "..": a dot segment would collapse in the URL
const DOT_SEGMENT = /^\.{1,2}(?![\s\S])/;
const STEP_TEXT = /^[^\p{C}]{1,200}(?![\s\S])/u;
const SUPERSTEP = /^(?:0|[1-9][0-9]{0,15})(?![\s\S])/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}(?![\s\S])/;
const MAX_JSON_FILE_BYTES = 1_048_576;
const ROW_REQUEST_FAILED = "Dataset row request failed, timed out, or returned invalid JSON.";
const TOKEN_UNREADABLE = "Could not read the token file.";
const ROW_CODES = ["dataset_not_found", "invalid_dataset", "invalid_request", "not_found", "body_too_large", "unauthorized", "invalid_token", "origin_forbidden",
  "host_forbidden", "idempotency_conflict", "idempotency_in_flight", "payload_too_large"];

/** Check before opening (FIFOs, devices, directories), then check the descriptor and cap the read even if the file grows. */
function readJsonFile(file: string, flag: string): string {
  const refusal = () => new UsageError(`Could not read ${flag} @file: use a readable regular file of at most 1 MiB.`);
  try {
    const before = statSync(file);
    if (!before.isFile() || before.size > MAX_JSON_FILE_BYTES) throw refusal();
    // Nonblocking open also covers a path replaced by a FIFO after the stat.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_JSON_FILE_BYTES) throw refusal();
      const buffer = Buffer.alloc(MAX_JSON_FILE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(fd, buffer, length, buffer.length - length, null);
        if (read === 0) break;
        length += read;
      }
      if (length > MAX_JSON_FILE_BYTES) throw refusal();
      return buffer.toString("utf8", 0, length);
    } finally { closeSync(fd); }
  } catch { throw refusal(); } // Never echo the path, an OS error or the file's contents.
}
function jsonOption(value: string, flag: string): unknown {
  let text = value;
  if (value.startsWith("@")) {
    requireValue(value.length > 1, `${flag} @file needs a file path.`);
    text = readJsonFile(resolve(process.cwd(), value.slice(1)), flag);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { throw new UsageError(`${flag} must be JSON or @file containing JSON.`); }
  requireValue(finiteJson(parsed), `${flag} must be JSON or @file containing JSON.`);
  return parsed;
}
function requireShape(ok: boolean): void { if (!ok) throw new RemoteError("invalid_response", "Invalid dataset row response."); }
function sameStep(source: unknown, runId: string, nodeId: string, superstep: number | undefined): boolean {
  return object(source) && field(source, "runId") === runId && field(source, "nodeId") === nodeId && count(field(source, "superstep"))
    && (superstep === undefined || field(source, "superstep") === superstep) && nullableText(field(source, "entryId"));
}
/** StudioDatasetRowAdded or StudioDatasetRowUpdated: the dataset asked for, one valid row (the one asked for), its row count. */
function validRowAnswer(answer: unknown, dataset: string, rowId: string | undefined): boolean {
  const row = field(answer, "row"), rows = field(answer, "rows");
  return finiteJson(answer) && field(answer, "protocol") === PROTOCOL && field(answer, "dataset") === dataset && validRow(row)
    && count(rows) && (rows as number) >= 1 && (rows as number) <= 10000 && (rowId === undefined || field(row, "id") === rowId);
}
function validPreview(answer: unknown, runId: string, nodeId: string, superstep: number | undefined): boolean {
  return finiteJson(answer) && field(answer, "protocol") === PROTOCOL && object(answer) && Object.hasOwn(answer, "input")
    && Object.hasOwn(answer, "output") && sameStep(field(answer, "source"), runId, nodeId, superstep);
}
function validDeleted(answer: unknown, dataset: string, rowId: string): boolean {
  return finiteJson(answer) && field(answer, "protocol") === PROTOCOL && field(answer, "dataset") === dataset && field(answer, "rowId") === rowId
    && count(field(answer, "rows"));
}
/** One request, never retried. A refusal is a StudioReplyError naming only a known code; any other status is not the contract. */
async function rowsRequest(url: URL, method: string, bearer: string, timeoutMs: number, expected: number, body?: unknown, key?: string): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, accept: "application/json",
    ...(body === undefined ? {} : { "content-type": "application/json" }), ...(key === undefined ? {} : { "idempotency-key": key }) };
  let response: Response, answer: unknown;
  try {
    response = await fetch(url, { method, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    answer = await readStudioResponse(response, ROW_CODES);
  } catch (error) {
    if (error instanceof StudioReplyError) throw error;
    throw new RemoteError("request_failed", ROW_REQUEST_FAILED);
  }
  requireShape(ownField(response, "status") === expected);
  return answer;
}
/** What to do about a refusal, from its code (and status, for invalid_dataset's two meanings). Fixed text only. */
function rowNextStep(message: string, dataset: string): string {
  const match = regExpExec(/^([a-z_]+)(?: \(HTTP ([0-9]{3})\))?/, message);
  const code = match === null ? undefined : match[1], status = match === null ? undefined : match[2];
  switch (code) {
    case "invalid_request": return "next: check the dataset name, the row id and the JSON values; omega datasets --help lists each form.";
    case "dataset_not_found": return `next: omega datasets get ${dataset} lists the dataset's rows and their ids.`;
    case "not_found": return "next: check the run id; omega runs list shows this server's runs.";
    case "invalid_dataset": return status === "422"
      ? "next: the run has no such step, or no stored input; check --node and --superstep against the run."
      : `next: fix or remove the line the server names in ${dataset}.jsonl, or use another dataset (one holds at most 10000 rows).`;
    case "body_too_large": return "next: send a smaller --input or --expected.";
    case "unauthorized": return "next: give this server's own token (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile).";
    case "invalid_token": return "next: give this server's own token, not its sha256 digest (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile).";
    case "origin_forbidden": case "host_forbidden": return "next: use the server URL that omega dev or omega serve printed.";
    case "idempotency_conflict": return "next: this --idempotency-key was used for another request; use a new key.";
    case "idempotency_in_flight": return "next: the first request with this key has not answered yet; wait, then repeat it with the same --idempotency-key.";
    case "payload_too_large": return "next: the answer is over 1 MiB; check that --server is a Studio server.";
    default: return "next: check that the Studio server is running and reachable, then try again.";
  }
}
async function rowsCommand(args: readonly string[], stdout: (text: string) => void): Promise<number> {
  let redact = (text: string) => text;
  const human = (text: string) => redact(cutForDisplay(printable(redact(text)), 320));
  const out = (text: string) => stdout(redact(text));
  const shown = (value: unknown) => jsonLine(value).trimEnd();
  const say = (line: string) => out(`${human(line)}\n`);
  // posted: an add was sent (its key is `key`); changed: an update or removal was sent.
  let target = "", key: string | undefined, step: number | undefined, posted = false, changed = false;
  try {
    const verb = Object.hasOwn(args, 0) ? args[0]! : "";
    requireValue(ROW_VERBS.includes(verb), "Unknown datasets rows action: use add, update, rm or add-run.");
    const allowed = ["--server", "--token-file", "--timeout", "--json", ...(verb === "add" ? ["--input", "--expected", "--idempotency-key"]
      : verb === "update" ? ["--input", "--expected"] : verb === "rm" ? ["--yes"] : ["--node", "--superstep", "--dry-run", "--idempotency-key"])];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), "Unknown or repeated option.");
      const value = ["--yes", "--json", "--dry-run"].includes(arg) ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    requireValue(positional.length === (verb === "add" ? 1 : 2), "Wrong number of arguments.");
    target = positional[0]!;
    requireValue(name(target), "Invalid dataset name: use 1-64 letters, digits, _ or -, starting with a letter or digit.");
    const second = verb === "add" ? "" : positional[1]!;
    if (verb === "update" || verb === "rm") requireValue(regExpTest(ROW_ID, second), "Invalid row id: use 1-128 letters, digits, _ . : or -.");
    if (verb === "add-run") requireValue(regExpTest(STEP_TEXT, second) && !regExpTest(DOT_SEGMENT, second), "Invalid run id: use 1-200 characters without control characters.");
    const node = options.get("--node") ?? "";
    if (verb === "add-run") {
      requireValue(options.has("--node"), "datasets rows add-run needs --node <nodeId>.");
      requireValue(regExpTest(STEP_TEXT, node), "Invalid --node: use 1-200 characters without control characters.");
    }
    const superstepText = options.get("--superstep");
    requireValue(superstepText === undefined || (regExpTest(SUPERSTEP, superstepText) && Number.isSafeInteger(Number(superstepText))),
      "--superstep must be a whole number of at least 0.");
    const superstep = superstepText === undefined ? undefined : Number(superstepText);
    const givenKey = options.get("--idempotency-key");
    requireValue(givenKey === undefined || (regExpTest(IDEMPOTENCY_KEY, givenKey) && !givenKey.startsWith("p.v1.") && !givenKey.startsWith("batch-")),
      "--idempotency-key must be 1 to 255 visible ASCII characters, not starting with p.v1. or batch-.");
    if (verb === "add") requireValue(options.has("--input"), "datasets rows add needs --input <json|@file>.");
    if (verb === "update") requireValue(options.has("--input") || options.has("--expected"), "datasets rows update needs --input or --expected (or both).");
    if (verb === "rm") requireValue(options.has("--yes"), "Removing a row requires --yes.");
    // Both @files are read, bounded, before the token or any request.
    const inputText = options.get("--input"), expectedText = options.get("--expected");
    const input = inputText === undefined ? undefined : jsonOption(inputText, "--input");
    const expected = expectedText === undefined ? undefined : jsonOption(expectedText, "--expected");
    const { address, timeoutMs, readToken } = studioTarget(options);
    const bearer = await readToken().catch((error: unknown) => {
      if (error instanceof UsageError) throw error;
      throw new RemoteError("request_failed", TOKEN_UNREADABLE);
    });
    if (bearer) redact = (text) => splitLiteral(text, bearer).join("[redacted]");
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, bearer), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    const mask = bearerMask(bearer); redact = mask.redact;
    const base = regExpReplace(address.pathname, /\/+$/, "");
    const api = base.endsWith("/studio/v1") ? base : `${base}/studio/v1`;
    const rowsPath = `${api}/datasets/${encodeURIComponent(target)}/rows`;
    const at = (path: string, search = ""): URL => { const next = new URL(address); next.pathname = path; next.search = search; return next; };
    const json = options.has("--json");
    const values = (row: unknown) => { say(`input: ${shown(field(row, "input"))}`); say(`expected: ${shown(field(row, "output"))}`); };

    if (verb === "add-run") {
      const search = new URLSearchParams({ nodeId: node, ...(superstep === undefined ? {} : { superstep: String(superstep) }) });
      const previewed = await rowsRequest(at(`${api}/runs/${encodeURIComponent(second)}/test-row`, search.toString()), "GET", bearer, timeoutMs, 200);
      requireShape(validPreview(previewed, second, node, superstep));
      const taken = field(field(previewed, "source"), "superstep") as number;
      if (options.has("--dry-run")) {
        const masked = mask.redactValue(previewed);
        if (json) out(mask.serialized(jsonLine(masked)));
        else { say(`Run ${second} node ${node} superstep ${taken} would add (nothing written):`); values(masked); }
        return 0;
      }
      // The step form, pinned to the superstep the preview resolved, so the row kept is the row shown.
      key = givenKey ?? randomUUID(); step = taken; posted = true;
      const answer = await rowsRequest(at(rowsPath), "POST", bearer, timeoutMs, 201, { step: { runId: second, nodeId: node, superstep: taken } }, key);
      requireShape(validRowAnswer(answer, target, undefined) && sameStep(field(field(answer, "row"), "source"), second, node, taken));
      const masked = mask.redactValue(answer), row = field(masked, "row");
      if (json) out(mask.serialized(jsonLine(masked)));
      else { say(`Took run ${second} node ${node} superstep ${taken} as row ${field(row, "id")} in ${target} (${field(masked, "rows")} rows).`); values(row); }
      return 0;
    }
    if (verb === "add") {
      key = givenKey ?? randomUUID(); posted = true;
      const answer = await rowsRequest(at(rowsPath), "POST", bearer, timeoutMs, 201, expected === undefined ? { input } : { input, output: expected }, key);
      requireShape(validRowAnswer(answer, target, undefined) && field(field(answer, "row"), "source") === null);
      const masked = mask.redactValue(answer);
      if (json) out(mask.serialized(jsonLine(masked)));
      else say(`Added row ${field(field(masked, "row"), "id")} to ${target} (${field(masked, "rows")} rows).`);
      return 0;
    }
    const rowPath = `${rowsPath}/${encodeURIComponent(second)}`;
    changed = true;
    if (verb === "update") {
      const change = { ...(input === undefined ? {} : { input }), ...(expected === undefined ? {} : { output: expected }) };
      const answer = await rowsRequest(at(rowPath), "PATCH", bearer, timeoutMs, 200, change);
      requireShape(validRowAnswer(answer, target, second));
      const masked = mask.redactValue(answer);
      if (json) out(mask.serialized(jsonLine(masked)));
      else say(`Updated row ${second} in ${target} (${field(masked, "rows")} rows).`);
      return 0;
    }
    const answer = await rowsRequest(at(rowPath), "DELETE", bearer, timeoutMs, 200);
    requireShape(validDeleted(answer, target, second));
    const masked = mask.redactValue(answer);
    if (json) out(mask.serialized(jsonLine(masked)));
    else say(`Removed row ${second} from ${target} (${field(masked, "rows")} rows left).`);
    return 0;
  } catch (error) {
    const lostAdd = () => out(`next: the row may have been added. Check with omega datasets get ${target}, or repeat with --idempotency-key ${key}${step === undefined ? "" : ` --superstep ${step}`} to add it at most once.\n`);
    if (error instanceof StudioReplyError) {
      out(`error: ${error.message}\n`);
      // With a status the server refused; without one it answered 2xx with more than this CLI reads (1 MiB), so a
      // write it was sent may have happened.
      const status = regExpExec(/\(HTTP ([0-9]{3})\)/, error.message);
      // A 4xx refused the request; any other status after a sent add may still have written the row.
      if (status !== null && !(posted && !status[1]!.startsWith("4"))) say(rowNextStep(error.message, target));
      else if (status !== null) lostAdd();
      else if (posted) lostAdd();
      else if (changed) say(`next: the change may have been applied; check with omega datasets get ${target}.`);
      else say(rowNextStep(error.message, target));
      return 1;
    }
    const usage = error instanceof UsageError;
    const message = usage || error instanceof RemoteError || error instanceof BearerKeyCollision ? error.message : "Dataset row output failed.";
    out(`error: ${error instanceof RemoteError ? error.code : usage ? "invalid_request" : "request_failed"}: ${human(message)}\n`);
    // An add whose answer was lost may have been kept: say how to check, and how to repeat it at most once (key and
    // name are checked visible ASCII, so the line is never cut).
    if (posted) lostAdd();
    else if (changed && !usage) say(`next: the change may have been applied; check with omega datasets get ${target}.`);
    else if (error instanceof RemoteError && error.message === ROW_REQUEST_FAILED) say(rowNextStep("request_failed", target));
    else if (error instanceof RemoteError && error.message === TOKEN_UNREADABLE) say("next: check that --token-file (or OMEGA_DATASETS_TOKEN_FILE, or the profile's tokenFile) names a readable file.");
    return usage ? 2 : 1;
  }
}
