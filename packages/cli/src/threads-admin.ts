/**
 * `omega threads state|history|create|update|delete|prune|copy`: thread administration over the Studio thread routes.
 * Reads (state, history) take a flag pair, the OMEGA_THREADS pair or the active profile, as `threads list` does. Writes
 * (create, update, delete, prune, copy) take an explicit flag pair or the OMEGA_THREADS pair and never a profile. Every
 * write is sent once, never retried, and carries the caller's Idempotency-Key when one is given (prune takes none: the
 * server ignores the header there). A destructive write
 * (delete, prune) asks first on a terminal, refuses off a terminal without --yes, and with --dry-run sends no write.
 * Exit codes are the ones `omega threads list` and `omega runs` use: 0 done, 1 the server refused or could not be
 * reached (or a prune skipped a thread), 2 a bad argument, refused before any request.
 */
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile, type ProfileTokenHome } from "./profile-token-file.js";
import {
  activeProfileConnection, bearerSource, checkIdempotencyKey, jsonLine, readJsonInputFile, RemoteError, RemoteStatusError, request, serverUrl, UsageError
} from "./runs-remote.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";

export interface ThreadsAdminIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Whether a person can answer a question (default: standard input is a terminal). */
  readonly interactive?: boolean;
  /** Whether standard error is a terminal, where the rerun tip prints (default: process.stderr.isTTY). */
  readonly stderrTerminal?: boolean;
  /** Asks the question and resolves true for a yes (default: one line from standard input). */
  readonly confirm?: (question: string) => Promise<boolean>;
  /** The clock `--older-than <duration>` counts back from (default: the system clock). */
  readonly now?: () => number;
}

export const THREADS_ADMIN_ACTIONS = ["state", "history", "create", "update", "delete", "prune", "copy"] as const;
const WRITES: readonly string[] = ["create", "update", "delete", "prune", "copy"];
export const THREADS_ADMIN_USAGE = [
  "omega threads state <threadId> [--checkpoint <checkpointId>] [--subgraphs] [--json] [--server <url>] [--token-file <path>]",
  "omega threads history <threadId> [--limit <n>] [--before <checkpointId>] [--json] [--server <url>] [--token-file <path>]",
  "omega threads create [--thread-id <id>] [--metadata <json> | --metadata-file <path>] [--if-exists <raise|do_nothing>] [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "omega threads update <threadId> (--metadata <json> | --metadata-file <path>) [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "omega threads delete <threadId> [--yes] [--dry-run] [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "omega threads prune (<threadId>... | --older-than <duration|iso> [--status <status>]) [--dry-run] [--yes] [--json] --server <url> --token-file <path>",
  "omega threads copy <threadId> [--name <name>] [--idempotency-key <key>] [--json] --server <url> --token-file <path>"
];
const CONNECTION_HELP = [
  "Connection",
  "  Reads: --server/--token-file, else OMEGA_THREADS_SERVER/OMEGA_THREADS_TOKEN_FILE, else the active profile's server and token.",
  "  Writes: --server/--token-file or the OMEGA_THREADS pair only, never a profile. A partial pair fails; sources are never mixed."
];
const DETAILS_HELP = [
  "Details",
  "  list --limit takes 1 to 200. list and count take no filters and read only the first server page (--offset is not supported).",
  "  list shows at most 50 threads in human output. count sends one list request with limit=1 and prints",
  "    the server's total ({\"count\": n} with --json).",
  "  Each write is sent once and never retried. On create, update, delete and copy, --idempotency-key makes",
  "    a repeat with the same key return the first answer. Without a key, a rerun of create without",
  "    --thread-id, or of copy, after a lost answer can make a second thread.",
  "  prune takes no key (the server ignores one there, and a repeated prune skips the threads already gone).",
  "  delete and prune ask first on a terminal and refuse without --yes elsewhere. --dry-run sends no write",
  "    (prune with ids reads which of them the server has).",
  "  update replaces the thread's metadata whole.",
  "  prune takes up to 100 ids per request and runs a longer list in batches; when a batch fails, the threads",
  "    earlier batches deleted or skipped are still printed, then the error, with exit 1.",
  "  --older-than takes a duration of at most 100 years, such as 30d, 12h, 90m or 600s, or an ISO-8601",
  "    instant with a zone.",
  "  Requests time out after 30 s. Each response, and the JSON list output, is bounded to 1 MiB."
];
const EXIT_HELP = [
  "Exit codes: 0 done · 1 server refused or unreachable, or a prune skipped a thread · 2 bad argument",
  "Every public command: omega help --all"
];
/** What one action's own --help prints after its usage line. */
export const THREADS_ADMIN_HELP = `${[...CONNECTION_HELP, "", ...DETAILS_HELP, "", ...EXIT_HELP].join("\n")}\n`;
/**
 * The `omega threads --help` page, list, get and count included (cli-main.ts prints it for the whole family), in about 30
 * lines. Read and Write hold exactly the usage lines `help --all` prints: scripts/docs/generate-cli-reference.mjs expands
 * a collapsed `help --all` line from this page, joining a folded line's deeper-indented rest back on, and reads any line
 * that starts with `omega ` as a usage entry (so the lead sentence and the Notes never start with it). Every write
 * example carries the flag pair a write needs. The write details are in each write's own --help (THREADS_ADMIN_HELP).
 */
export const THREADS_HELP = `${[
  "omega threads — list, inspect and manage threads on a Studio server",
  "A thread keeps one conversation's runs, checkpoints and metadata, so a later run can pick up where it left off.",
  "",
  "Read",
  "  omega threads list [--limit <n>] [--json] [--server <url>] [--token-file <path>]",
  "  omega threads get <threadId> [--json] [--server <url>] [--token-file <path>]",
  "  omega threads count [--json] [--server <url>] [--token-file <path>]",
  "  omega threads state <threadId> [--checkpoint <checkpointId>] [--subgraphs] [--json] [--server <url>] [--token-file <path>]",
  "  omega threads history <threadId> [--limit <n>] [--before <checkpointId>] [--json] [--server <url>] [--token-file <path>]",
  "",
  "Write",
  "  omega threads create [--thread-id <id>] [--metadata <json> | --metadata-file <path>] [--if-exists <raise|do_nothing>]",
  "      [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "  omega threads update <threadId> (--metadata <json> | --metadata-file <path>) [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "  omega threads copy <threadId> [--name <name>] [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "  omega threads delete <threadId> [--yes] [--dry-run] [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
  "  omega threads prune (<threadId>... | --older-than <duration|iso> [--status <status>]) [--dry-run] [--yes] [--json] --server <url> --token-file <path>",
  "",
  ...CONNECTION_HELP,
  "",
  "Examples",
  "  omega threads create --idempotency-key first-run --server <url> --token-file <path>",
  "  omega threads update thread_123 --metadata '{\"purpose\":\"demo\"}' --server <url> --token-file <path>",
  "  omega threads prune --older-than 30d --dry-run --server <url> --token-file <path>",
  "",
  "Notes",
  "  list shows at most 50 threads (--limit takes 1 to 200); list and count read only the first server page and take no filters.",
  "  delete and prune ask first on a terminal and need --yes elsewhere; --dry-run sends no write.",
  "  Keys, retries, prune batches and --older-than: run any write with --help, such as omega threads prune --help.",
  "",
  ...EXIT_HELP
].join("\n")}\n`;

const CAP = 1048576, HISTORY_PAGE = 200, PRUNE_BATCH = 100, LIST_PAGE = 200, MAX_CANDIDATES = 10000;
/** Most ids one thread list's `ids` may name (studio-protocol STUDIO_THREAD_IDS_LIMIT). */
const IDS_PAGE = 100;
/** The farthest back `--older-than <duration>` may reach: 100 years of 365.25 days. */
const MAX_AGE_SECONDS = 3_155_760_000;
const RERUN_HINT = "tip: add --idempotency-key <k> so a retry cannot create a second thread\n";
const REQUEST_FAILED = "Thread request failed, timed out, or returned invalid JSON; check the connection and token file.";
const STATUSES = ["idle", "busy", "waiting", "paused", "interrupted", "error"];
const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)(?![\s\S])/;
const THREAD_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}(?![\s\S])/;

interface ActionSpec { readonly values: readonly string[]; readonly switches: readonly string[]; readonly positional: "one" | "none" | "many" }
const SPECS: Readonly<Record<string, ActionSpec>> = {
  state: { values: ["--checkpoint"], switches: ["--subgraphs"], positional: "one" },
  history: { values: ["--limit", "--before"], switches: [], positional: "one" },
  create: { values: ["--thread-id", "--metadata", "--metadata-file", "--if-exists", "--idempotency-key"], switches: [], positional: "none" },
  update: { values: ["--metadata", "--metadata-file", "--idempotency-key"], switches: [], positional: "one" },
  delete: { values: ["--idempotency-key"], switches: ["--yes", "--dry-run"], positional: "one" },
  prune: { values: ["--older-than", "--status"], switches: ["--yes", "--dry-run"], positional: "many" },
  copy: { values: ["--name", "--idempotency-key"], switches: [], positional: "one" }
};

function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function printable(value: string): string { return regExpReplace(value, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : undefined;
}
function invalidResponse(): never { throw new RemoteError("Invalid thread response."); }
/** A refusal a person reads as its message alone; --json keeps the machine code in front of it. */
class ThreadRefusal extends RemoteError {
  constructor(message: string, readonly code: string, readonly exit: 1 | 2) { super(message); }
}
/** A value as one shell word: bare when it holds only plain characters, else single-quoted. */
function shellWord(value: string): string {
  return regExpTest(/^[A-Za-z0-9_\/.:@%+=,~-]+(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`;
}
/** The text an error is reported with: a usage or server refusal in its own words, anything else as a failed request. */
function failureText(error: unknown): string { return error instanceof UsageError || error instanceof RemoteError ? error.message : REQUEST_FAILED; }

/** A thread id as an existing thread's routes carry it: one URL path segment. */
function segment(id: string): string {
  requireValue(text(id) && id.length <= 4096 && id !== "." && id !== "..", "Thread ID must be nonempty and usable as a URL segment.");
  try { return encodeURIComponent(id); } catch { throw new UsageError("This thread ID cannot be transported as a URL segment."); }
}

interface ThreadSummary { readonly id: string; readonly name: unknown; readonly status: string; readonly createdAt: unknown; readonly updatedAt: unknown; readonly metadataKeys: string[] }
function summary(thread: unknown): ThreadSummary {
  if (!(object(thread) && text(field(thread, "id")) && typeof field(thread, "status") === "string")) invalidResponse();
  const metadata = field(thread, "metadata");
  return { id: field(thread, "id") as string, name: field(thread, "name") ?? null, status: field(thread, "status") as string, createdAt: field(thread, "createdAt") ?? null,
    updatedAt: field(thread, "updatedAt") ?? null, metadataKeys: object(metadata) ? Object.keys(metadata) : [] };
}

/** `30d`, `12h`, `90m` or `600s`, or an ISO-8601 instant with a zone: the cutoff as epoch milliseconds. */
function cutoffOf(value: string, now: number): number {
  const refuse = () => new UsageError("--older-than must be a duration such as 30d, 12h, 90m or 600s, or an ISO-8601 instant with a zone, such as 2026-01-01T00:00:00Z.");
  if (regExpTest(ISO_INSTANT, value)) {
    const at = Date.parse(value);
    requireValue(Number.isFinite(at), "--older-than is not a valid instant.");
    return at;
  }
  const match = regExpTest(/^[1-9]\d{0,8}[dhms](?![\s\S])/, value);
  if (!match) throw refuse();
  const unit = value.charAt(value.length - 1), amount = Number(regExpReplace(value, /[dhms](?![\s\S])/, ""));
  const seconds = amount * (unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1);
  requireValue(seconds <= MAX_AGE_SECONDS, "--older-than may reach back at most 100 years (36525d).");
  return now - seconds * 1000;
}

async function metadataOption(options: ReadonlyMap<string, string>): Promise<Record<string, unknown> | undefined> {
  const inline = options.get("--metadata"), file = options.get("--metadata-file");
  requireValue(inline === undefined || file === undefined, "Choose one: --metadata or --metadata-file.");
  if (inline === undefined && file === undefined) return undefined;
  let parsed: unknown;
  if (inline !== undefined) { try { parsed = JSON.parse(inline); } catch { throw new UsageError("--metadata must hold a JSON object, such as '{\"team\": \"a\"}'."); } }
  else parsed = await readJsonInputFile(file!, "--metadata-file");
  requireValue(object(parsed), "Thread metadata must be a JSON object.");
  return parsed as Record<string, unknown>;
}

/** Everything checked here runs before any token read or request. */
function parseArguments(action: string, args: readonly string[]): { options: Map<string, string>; positional: string[] } {
  const spec = SPECS[action]!;
  const values = ["--server", "--token-file", ...spec.values], switches = ["--json", ...spec.switches];
  const options = new Map<string, string>(), positional: string[] = [];
  const takes = (spec.positional === "none" ? "takes no arguments" : spec.positional === "one" ? "takes one thread id" : "takes thread ids or --older-than");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") { positional.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    requireValue((values.includes(arg) || switches.includes(arg)) && !options.has(arg), `Unknown or repeated option for omega threads ${action}: ${arg}.`);
    const value = switches.includes(arg) ? "true" : args[++i];
    requireValue(value !== undefined && value.length > 0 && !(values.includes(arg) && value.startsWith("--")), `Missing value for ${arg}.`);
    options.set(arg, value);
  }
  requireValue(spec.positional === "many" ? true : positional.length === (spec.positional === "one" ? 1 : 0), `omega threads ${action} ${takes}.`);
  return { options, positional };
}

export async function threadsAdminCommand(args: readonly string[], io: ThreadsAdminIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? ownField(io, "stdout") : undefined) ?? ((value: string) => void process.stdout.write(value));
  const stderr = (Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined) ?? ((value: string) => void process.stderr.write(value));
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (value: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(value, spellings), bearerAll, "[redacted]") : value;
  const human = (value: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(value))), width);
  let token = "";
  /** Check the whole final output, never splicing into it: a residual bearer or an oversize result writes nothing. */
  const emit = (out: string) => {
    if (bearer !== undefined && regExpTest(bearer, out)) throw new RemoteError("Thread output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Thread output exceeds 1 MiB; nothing was written.");
    stdout(out);
  };
  const action = args[0] ?? "";
  if (args.slice(1).some((arg) => arg === "--help" || arg === "-h")) { stdout(`${THREADS_ADMIN_USAGE.filter((line) => line.startsWith(`omega threads ${action} `)).join("\n")}\n\n${THREADS_ADMIN_HELP}`); return 0; }
  let json = false;
  try {
    requireValue(Object.hasOwn(SPECS, action), "Unknown threads action.");
    const mutating = WRITES.includes(action);
    const { options, positional } = parseArguments(action, args.slice(1));
    json = options.has("--json");
    const idempotencyKey = options.get("--idempotency-key");
    checkIdempotencyKey(idempotencyKey);
    const now = ((Object.hasOwn(io, "now") ? ownField(io, "now") : undefined) ?? Date.now)();

    // Per-action checks, before any token read or request.
    const threadId = positional[0];
    const encoded = spec1(action) ? segment(threadId!) : undefined;
    let limit = 20;
    if (action === "history") {
      const raw = options.get("--limit");
      requireValue(raw === undefined || (regExpTest(/^\d{1,6}(?![\s\S])/, raw) && Number(raw) >= 1 && Number(raw) <= 10000), "--limit must be an integer from 1 to 10000.");
      if (raw !== undefined) limit = Number(raw);
    }
    let createBody: Record<string, unknown> | undefined, metadata: Record<string, unknown> | undefined;
    if (action === "create") {
      const id = options.get("--thread-id"), ifExists = options.get("--if-exists");
      requireValue(id === undefined || regExpTest(THREAD_ID, id), "--thread-id must be 1 to 128 ASCII id characters, without a leading dot or dash.");
      requireValue(ifExists === undefined || (id !== undefined && (ifExists === "raise" || ifExists === "do_nothing")), "--if-exists needs --thread-id and must be raise or do_nothing.");
      metadata = await metadataOption(options);
      createBody = { ...(id === undefined ? {} : { threadId: id }), ...(metadata === undefined ? {} : { metadata }), ...(ifExists === undefined ? {} : { ifExists }) };
    }
    if (action === "update") {
      metadata = await metadataOption(options);
      requireValue(metadata !== undefined, "omega threads update needs --metadata or --metadata-file.");
    }
    if (action === "copy") {
      const name = options.get("--name");
      requireValue(name === undefined || (name.trim() !== "" && name.length <= 200), "--name must be a non-empty string of at most 200 characters.");
    }
    let olderThan: number | undefined, status: string | undefined, ids: string[] = [];
    if (action === "prune") {
      const older = options.get("--older-than");
      status = options.get("--status");
      ids = positional;
      requireValue((ids.length > 0) !== (older !== undefined), "omega threads prune takes thread ids or --older-than, not both and not neither.");
      requireValue(status === undefined || older !== undefined, "--status only narrows --older-than.");
      requireValue(status === undefined || STATUSES.includes(status), `--status must be one of ${STATUSES.join(", ")}.`);
      for (const id of ids) segment(id);
      requireValue(new Set(ids).size === ids.length, "Thread ids must be distinct.");
      if (older !== undefined) olderThan = cutoffOf(older, now);
    }
    if (action === "delete" || action === "prune") {
      const dry = options.has("--dry-run"), yes = options.has("--yes");
      requireValue(!(dry && yes), "Choose one: --dry-run or --yes.");
      const interactive = Object.hasOwn(io, "interactive") ? io.interactive === true : process.stdin.isTTY === true;
      if (!(dry || yes || interactive)) {
        if (action === "delete") throw new ThreadRefusal(`refusing to delete thread ${threadId!} without confirmation (stdin is not a terminal). Re-run with --yes, or with --dry-run to preview.`, "invalid_request", 2);
        throw new UsageError(`omega threads ${action} removes data: pass --yes, or --dry-run to see what would go.`);
      }
    }

    // Connection: a whole tier, chosen before any token read.
    const flagServer = options.get("--server"), flagFile = options.get("--token-file");
    const envServer = env("OMEGA_THREADS_SERVER"), envFile = env("OMEGA_THREADS_TOKEN_FILE");
    let source: "flags" | "environment" | "profile", raw: string | undefined, tokenFile: string | undefined;
    let profileHomes: ProfileTokenHome[] = [];
    if (flagServer !== undefined || flagFile !== undefined) {
      requireValue(flagServer !== undefined && flagFile !== undefined, "--server and --token-file go together; environment and profile values are not mixed in.");
      [source, raw, tokenFile] = ["flags", flagServer, flagFile];
    } else if (envServer !== undefined || envFile !== undefined) {
      requireValue(envServer !== undefined && envServer !== "" && envFile !== undefined && envFile !== "", "OMEGA_THREADS_SERVER and OMEGA_THREADS_TOKEN_FILE go together and must not be empty.");
      [source, raw, tokenFile] = ["environment", envServer, envFile];
    } else {
      requireValue(!mutating, `omega threads ${action} changes data, so a profile is never used: pass --server and --token-file, or set OMEGA_THREADS_SERVER and OMEGA_THREADS_TOKEN_FILE.`);
      const active = activeProfileConnection(true);
      profileHomes = active.profileHomes;
      const c = active.connection;
      raw = c !== undefined && Object.hasOwn(c, "studioServer") ? ownField(c, "studioServer") : undefined;
      tokenFile = c !== undefined && Object.hasOwn(c, "tokenFile") ? ownField(c, "tokenFile") : undefined;
      requireValue(raw !== undefined && raw !== "" && tokenFile !== undefined && tokenFile !== "", "Use matched pairs: --server and --token-file, or OMEGA_THREADS_SERVER and OMEGA_THREADS_TOKEN_FILE, or the active profile server and token. Do not mix sources.");
      source = "profile";
    }
    const url = serverUrl(raw!);
    let candidate: string;
    try { candidate = (source === "profile" ? await readProfileTokenFile(tokenFile!, { profileHomes }) : await readFile(tokenFile!, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_THREADS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, candidate), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    token = candidate;
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    const base = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1(?![\s\S])/, "");
    const target = (path: string, query: Readonly<Record<string, string>> = {}) => {
      const located = new URL(url.href);
      located.pathname = `${base}/studio/v1${path}`;
      for (const key of Object.keys(query)) located.searchParams.set(key, ownField(query, key)!);
      return located;
    };
    const server = raw!;
    const line = (value: string, width = 320) => `${human(value, width)}\n`;
    /**
     * A next-step command over the connection this run used: the flag pair as given (one shell word each), the environment
     * pair by name (the output boundary masks a token-named variable's value, so its path would print masked), a profile bare.
     */
    const withConnection = (command: string) => source === "flags" ? `${command} --server ${shellWord(server)} --token-file ${shellWord(tokenFile!)}`
      : source === "environment" ? `${command} (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)` : command;
    /** A refused read or write in this command's words: a missing thread by name, a busy thread with the server's own reason (cut and redacted), else the code. */
    const refusal = (error: unknown): never => {
      if (!(error instanceof RemoteStatusError)) throw error;
      if (error.status === 404 && threadId !== undefined && (error.code === undefined || error.code === "thread_not_found" || error.code === "not_found")) {
        throw new ThreadRefusal(`no thread ${threadId} on this server. List threads with: ${withConnection("omega threads list")}`, error.code ?? "thread_not_found", 1);
      }
      if (error.status === 409 && error.code === "thread_busy") {
        const reason = error.serverMessage === undefined ? "the server gave no reason" : regExpReplace(human(error.serverMessage, 240), /[.\s]+(?![\s\S])/, "");
        throw new RemoteError(`Thread ${threadId ?? ""} is busy: ${reason}. Nothing was changed.`);
      }
      if (error.status === 409 && error.code === "thread_exists") throw new RemoteError("A thread with that id already exists; nothing was changed.");
      if (error.code !== undefined) throw new RemoteError(`The server refused the request: ${error.code} (HTTP ${error.status}).`);
      throw error;
    };
    const named = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (error) { return refusal(error); } };

    if (action === "state") {
      const query: Record<string, string> = { ...(options.has("--subgraphs") ? { subgraphs: "true" } : {}), ...(options.get("--checkpoint") === undefined ? {} : { checkpointId: options.get("--checkpoint")! }) };
      const answer = await named(() => request(target(`/threads/${encoded}/state`, query), token, { noun: "Thread state", errorCode: true }));
      if (!(object(answer) && field(answer, "threadId") === threadId)) invalidResponse();
      const state = field(answer, "state"), native = field(answer, "native"), unavailable = field(answer, "subgraphsUnavailable");
      const interrupts = Array.isArray(field(native, "interrupts")) ? field(native, "interrupts") as unknown[] : [];
      const view = {
        server, threadId, runId: field(answer, "runId") ?? null, status: field(state, "status") ?? null, checkpointId: field(state, "checkpointId") ?? null,
        phase: field(state, "phase") ?? null, superstep: field(state, "superstep") ?? null, values: field(state, "values") ?? null,
        next: strings(field(state, "next")) ?? [], createdAt: field(native, "created_at") ?? null, interrupts,
        ...(Array.isArray(field(answer, "subgraphs")) ? { subgraphs: field(answer, "subgraphs") } : {}),
        // A run kind that records no child workflow state says so instead of listing subgraphs.
        ...(object(unavailable) ? { subgraphsUnavailable: unavailable } : {})
      };
      if (json) emit(jsonLine(view, token, redact));
      else {
        const next = view.next.length === 0 ? "(none)" : view.next.join(", ");
        emit(line(`thread ${threadId}  run ${view.runId ?? "(none)"}  status ${view.status ?? "(no run yet)"}`)
          + line(`checkpoint ${view.checkpointId ?? "(none)"}  phase ${view.phase ?? "-"}  step ${view.superstep ?? "-"}${view.createdAt === null ? "" : `  created ${view.createdAt}`}`)
          + line(`next: ${next}`)
          + (interrupts.length > 0 ? line(`interrupts: ${interrupts.length}`) : "")
          + line(`values: ${view.values === null ? "(none)" : JSON.stringify(view.values)}`)
          + (Array.isArray(view.subgraphs) ? line(`subgraphs: ${view.subgraphs.length}`) : "")
          + (object(unavailable) ? line(`subgraphs unavailable: ${text(field(unavailable, "reason")) ? field(unavailable, "reason") as string : "(no reason given)"}${text(field(unavailable, "runKind")) ? ` (${field(unavailable, "runKind") as string})` : ""}`) : ""));
      }
      return 0;
    }

    if (action === "history") {
      const checkpoints: Record<string, unknown>[] = [];
      let before: string | null = options.get("--before") ?? null, more = true;
      while (more && checkpoints.length < limit) {
        const query: Record<string, string> = { limit: String(Math.min(limit - checkpoints.length, HISTORY_PAGE)), ...(before === null ? {} : { before }) };
        const page = await named(() => request(target(`/threads/${encoded}/history`, query), token, { noun: "Thread history", errorCode: true }));
        const items = field(page, "items"), cursor = field(page, "before");
        if (!(Array.isArray(items) && (cursor === null || text(cursor)))) invalidResponse();
        for (const item of items as unknown[]) {
          const checkpoint = field(item, "checkpoint"), meta = field(item, "metadata");
          if (!(object(checkpoint) && text(field(checkpoint, "id")))) invalidResponse();
          checkpoints.push({ id: field(checkpoint, "id"), runId: field(item, "runId") ?? null, step: field(meta, "step") ?? field(checkpoint, "superstep") ?? null,
            phase: field(checkpoint, "phase") ?? null, next: strings(field(checkpoint, "nextNodeIds")) ?? [], createdAt: field(checkpoint, "createdAt") ?? null });
        }
        before = cursor as string | null;
        more = before !== null && (items as unknown[]).length > 0;
      }
      const shown = checkpoints.filter((_, index) => index < limit);
      // The cursor of the next older page: the last shown checkpoint, or the server's when nothing was cut.
      const hasMore = shown.length < checkpoints.length || more;
      const next = hasMore ? String(shown[shown.length - 1]?.["id"] ?? before) : before;
      if (json) emit(jsonLine({ server, threadId, checkpoints: shown, before: shown.length === 0 ? null : next }, token, redact));
      else {
        let out = shown.length === 0 ? "(no checkpoints)\n" : "";
        for (const c of shown) out += line(`${c["id"]}  step ${c["step"]}  next ${(c["next"] as string[]).length === 0 ? "(none)" : (c["next"] as string[]).join(",")}  ${c["createdAt"]}`);
        if (hasMore && next !== null) out += line(`more: ${withConnection(`omega threads history ${threadId} --before ${next}`)}`, 2048);
        emit(out);
      }
      return 0;
    }

    // From here on, a write (or the dry-run read that stands for one).
    // Whether the last write was refused with a 4xx: the server made nothing, so a rerun cannot duplicate it.
    let refused = false;
    const send = async (method: "POST" | "PATCH" | "DELETE", path: string, body: unknown, key: string | undefined, onStatus?: (status: number) => void) => {
      try {
        return await request(target(path), token, { noun: "Thread", errorCode: true, ...(method === "DELETE" ? { method } : method === "PATCH" ? { method, body: JSON.stringify(body) }
          : { body: JSON.stringify(body), respondAsync: false }), acceptStatus: 201, ...(key === undefined ? {} : { idempotencyKey: key }), ...(onStatus === undefined ? {} : { onStatus }) });
      } catch (error) {
        refused = error instanceof RemoteStatusError && error.status >= 400 && error.status < 500;
        return refusal(error);
      }
    };
    /** A create or copy sent without a key (outside --json, with standard error on a terminal) prints the rerun tip after any outcome but a 4xx refusal. */
    const stderrTerminal = Object.hasOwn(io, "stderrTerminal") ? io.stderrTerminal === true : process.stderr.isTTY === true;
    const hinted = async (wanted: boolean, work: () => Promise<unknown>): Promise<unknown> => {
      const hint = wanted && stderrTerminal;
      try {
        const answer = await work();
        if (hint) stderr(RERUN_HINT);
        return answer;
      } catch (error) {
        if (hint && !refused) stderr(RERUN_HINT);
        throw error;
      }
    };
    const ask = async (question: string): Promise<boolean> => {
      if (options.has("--yes")) return true;
      const confirm = (Object.hasOwn(io, "confirm") ? ownField(io, "confirm") : undefined) ?? (async (q: string) => {
        // The prompt goes to standard error so --json output stays clean; the interface is closed so the process can exit.
        const output = Object.assign(new Writable({ write(chunk, _encoding, done) { stderr(String(chunk)); done(); } }), { columns: process.stderr.columns, isTTY: process.stderr.isTTY });
        if (process.stdin.isTTY === true) {
          const typed = await readTypedAnswer(`${q} [y/N] `, { output, endsWithInput: true }).catch((error: Error) => error);
          if (typeof typed === "string") return regExpTest(/^\s*y(?:es)?\s*(?![\s\S])/i, typed);
          if (typed.message.endsWith("Ctrl+C")) process.kill(process.pid, "SIGINT"); // as without a question
          return false;
        }
        const rl = createInterface({ input: process.stdin, output, terminal: false });
        try {
          const answer = await new Promise<string>((resolve) => { rl.once("close", () => resolve("")); rl.question(`${q} [y/N] `, resolve); });
          return regExpTest(/^\s*y(?:es)?\s*(?![\s\S])/i, answer);
        } finally { rl.close(); }
      });
      return confirm(question);
    };

    if (action === "create") {
      // A server-picked id has no other guard against a second thread on a rerun; a caller id is refused as thread_exists.
      let answered = 0;
      const answer = await hinted(idempotencyKey === undefined && !options.has("--thread-id") && !json,
        () => send("POST", "/threads", createBody, idempotencyKey, (status) => { answered = status; }));
      const row = summary(answer);
      // 201 made the thread; 200 is the existing thread (--if-exists do_nothing), or a keyed replay of that answer.
      const created = answered === 201;
      if (json) emit(jsonLine({ server, created, thread: row }, token, redact));
      else emit(created ? line(`Created thread ${row.id} (status: ${row.status})`) + line(`Next: ${withConnection(`omega threads state ${row.id}`)}`, 2048) : line(`exists ${row.id}  ${row.status}`));
      return 0;
    }
    if (action === "update") {
      const answer = await send("PATCH", `/threads/${encoded}`, { metadata }, idempotencyKey);
      const row = summary(answer);
      if (json) emit(jsonLine({ server, thread: row }, token, redact));
      else emit(line(`updated ${row.id}  metadata keys: ${row.metadataKeys.join(", ") || "(none)"}`));
      return 0;
    }
    if (action === "copy") {
      const name = options.get("--name");
      const answer = await hinted(idempotencyKey === undefined && !json, () => send("POST", `/threads/${encoded}/copy`, name === undefined ? {} : { name }, idempotencyKey));
      const row = summary(answer);
      if (json) emit(jsonLine({ server, copiedFrom: threadId, thread: row }, token, redact));
      else emit(line(`Copied ${threadId!} to ${row.id} (status: ${row.status})`) + line(`Next: ${withConnection(`omega threads state ${row.id}`)}`, 2048));
      return 0;
    }
    if (action === "delete") {
      if (options.has("--dry-run")) {
        const answer = await named(() => request(target(`/threads/${encoded}`), token, { noun: "Thread", errorCode: true }));
        const row = summary(answer);
        if (json) emit(jsonLine({ server, dryRun: true, wouldDelete: [row.id] }, token, redact));
        else emit(line(`would delete ${row.id}  ${row.status}  (dry run: nothing was sent)`));
        return 0;
      }
      if (!await ask(`Delete thread ${threadId} and its runs?`)) { stderr("error: invalid_request: not confirmed; nothing was deleted.\n"); return 2; }
      const answer = await send("DELETE", `/threads/${encoded}`, undefined, idempotencyKey);
      const deletedRuns = strings(field(answer, "deletedRunIds")), keptRuns = strings(field(answer, "keptRunIds"));
      if (!(field(answer, "threadId") === threadId && deletedRuns !== undefined && keptRuns !== undefined)) invalidResponse();
      if (json) emit(jsonLine({ server, deleted: { threadId, deletedRunIds: deletedRuns, keptRunIds: keptRuns } }, token, redact));
      else {
        // Studio deletes the runs it stores; a run the project's own run store holds stays (keptRunIds), without the thread.
        const removed = deletedRuns!.length, kept = keptRuns!.length, runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;
        emit(line(removed === 0 ? (kept === 0 ? `Deleted thread ${threadId!}; it had no runs.` : `Deleted thread ${threadId!}.`)
          : kept === 0 ? `Deleted thread ${threadId!} and its ${runs(removed)}.` : `Deleted thread ${threadId!} and ${removed} of its runs.`)
          + (kept === 0 ? "" : line(`${runs(kept)} kept: ${kept === 1 ? "it lives" : "they live"} in the project's own run store, which Studio does not delete from.`)));
      }
      return 0;
    }

    // prune
    if (olderThan !== undefined) {
      ids = [];
      const listed = new Set<string>();
      let offset = 0, truncated = false, scanning = true;
      while (scanning) {
        // Only the id and the age (and the status --status filters on): full views carry every run and could pass the 1 MiB answer bound.
        const page = await request(target("/threads", { limit: String(LIST_PAGE), offset: String(offset), sort: "updatedAt", order: "asc",
          select: status === undefined ? "id,updatedAt" : "id,updatedAt,status", ...(status === undefined ? {} : { status }) }), token, { noun: "Thread", errorCode: true });
        const rows = field(page, "threads"), next = field(page, "nextOffset");
        if (!(Array.isArray(rows) && (next === null || (typeof next === "number" && Number.isSafeInteger(next) && next > offset)))) invalidResponse();
        for (const row of rows as unknown[]) {
          const id = field(row, "id"), updated = Date.parse(String(field(row, "updatedAt")));
          if (!text(id) || !Number.isFinite(updated)) invalidResponse();
          // Oldest first: the first thread that is not older ends the scan.
          if (updated >= olderThan) { scanning = false; break; }
          // Offset paging can list a thread twice when others change threads mid-scan; a prune batch refuses a repeated id whole.
          if (listed.has(id as string)) continue;
          if (ids.length >= MAX_CANDIDATES) { truncated = true; scanning = false; break; }
          listed.add(id as string);
          ids.push(id as string);
        }
        if (next === null) scanning = false; else offset = next as number;
      }
      if (truncated) stderr(`note: more than ${MAX_CANDIDATES} threads match; this run takes the oldest ${MAX_CANDIDATES}. Run it again for the rest.\n`);
    }
    const cutoffIso = olderThan === undefined ? undefined : new Date(olderThan).toISOString();
    /** A dry run's last line: the command that runs it for real, the same selection and connection with --yes in place of --dry-run. */
    const realRun = (selection: readonly string[], count: number) => {
      const lead = `To delete ${count === 1 ? "it" : "them"}, run: `, command = withConnection(["omega threads prune", ...selection.map(shellWord), "--yes"].join(" "));
      return lead.length + command.length <= 2048 ? line(`${lead}${command}`, 2048) : line(`To delete ${count === 1 ? "it" : "them"}, run the same command with --yes in place of --dry-run.`);
    };
    if (options.has("--dry-run") && olderThan === undefined) {
      // Named ids: read which of them the server has, IDS_PAGE at a time. An id outside the server's id rule cannot exist there
      // (and would refuse the whole list), so it is never asked about.
      const found = new Map<string, string>(), asked = ids.filter((id) => regExpTest(THREAD_ID, id));
      for (let start = 0; start < asked.length; start += IDS_PAGE) {
        const page = await request(target("/threads", { ids: asked.slice(start, start + IDS_PAGE).join(","), select: "id,status", limit: String(IDS_PAGE) }), token, { noun: "Thread", errorCode: true });
        const rows = field(page, "threads");
        if (!Array.isArray(rows)) invalidResponse();
        for (const row of rows as unknown[]) {
          const id = field(row, "id"), state = field(row, "status");
          if (!text(id) || typeof state !== "string") invalidResponse();
          found.set(id as string, state as string);
        }
      }
      const would = ids.filter((id) => found.has(id)), missing = ids.filter((id) => !found.has(id));
      if (json) emit(jsonLine({ server, dryRun: true, strategy: "delete", wouldDelete: would, notFound: missing }, token, redact));
      else emit(ids.map((id) => found.has(id) ? line(`would delete ${id}  ${found.get(id) ?? ""}`) : line(`not on the server: ${id}`)).join("")
        + line(`${would.length} thread${would.length === 1 ? "" : "s"} would be deleted, ${missing.length} not on the server (dry run: nothing was sent)`)
        // Only the ids the server has: an id it does not have would come back skipped, with exit 1.
        + (would.length > 0 ? realRun(would, would.length) : ""));
      return 0;
    }
    if (options.has("--dry-run")) {
      if (json) emit(jsonLine({ server, dryRun: true, strategy: "delete", wouldDelete: ids }, token, redact));
      else emit(ids.length === 0 ? line("(no threads match)") : ids.map((id) => line(`would delete ${id}`)).join("") + line(`${ids.length} thread${ids.length === 1 ? "" : "s"} would be deleted (dry run: nothing was sent)`)
        + realRun(["--older-than", options.get("--older-than")!, ...(status === undefined ? [] : ["--status", status])], ids.length));
      return 0;
    }
    if (ids.length === 0) {
      if (json) emit(jsonLine({ server, dryRun: false, strategy: "delete", deleted: [], skipped: [], prunedCount: 0, complete: true }, token, redact));
      else emit(line("(no threads match)"));
      return 0;
    }
    if (!await ask(`Delete ${ids.length} thread${ids.length === 1 ? "" : "s"} and their runs?`)) { stderr("error: invalid_request: not confirmed; nothing was deleted.\n"); return 2; }
    const deleted: string[] = [], skipped: Array<{ threadId: string; code: string }> = [], receiptFailed: string[] = [];
    const batches = Math.ceil(ids.length / PRUNE_BATCH);
    let failure: { batch: number; message: string } | undefined;
    // The server ignores Idempotency-Key on prune, so none is sent. Batches count from 1.
    for (let start = 0, batch = 1; start < ids.length; start += PRUNE_BATCH, batch++) {
      try {
        const answer = await send("POST", "/threads/prune", { threadIds: ids.slice(start, start + PRUNE_BATCH), strategy: "delete", ...(cutoffIso === undefined ? {} : { updatedBefore: cutoffIso }) }, undefined);
        const done = field(answer, "deleted"), skips = field(answer, "skipped"), noReceipt = field(answer, "receiptFailed");
        if (!(Array.isArray(done) && Array.isArray(skips) && (noReceipt === undefined || strings(noReceipt) !== undefined))) invalidResponse();
        // A batch's answer is read whole before any of it is recorded.
        const batchDeleted: string[] = [], batchSkipped: Array<{ threadId: string; code: string }> = [];
        for (const item of done as unknown[]) { const id = field(item, "threadId"); if (!text(id)) invalidResponse(); batchDeleted.push(id as string); }
        for (const item of skips as unknown[]) {
          const id = field(item, "threadId"), code = field(item, "code");
          if (!text(id) || !text(code)) invalidResponse();
          batchSkipped.push({ threadId: id as string, code: code as string });
        }
        deleted.push(...batchDeleted); skipped.push(...batchSkipped); receiptFailed.push(...(strings(noReceipt) ?? []));
      } catch (error) {
        // The server keeps what earlier batches did: report them, then this failure, with exit 1.
        failure = { batch, message: failureText(error) };
        break;
      }
    }
    const report = { server, dryRun: false, strategy: "delete", deleted, skipped, prunedCount: deleted.length, ...(receiptFailed.length > 0 ? { receiptFailed } : {}),
      complete: failure === undefined, ...(failure === undefined ? {} : { failedBatch: failure.batch, error: human(failure.message) }) };
    if (json) emit(jsonLine(report, token, redact));
    else {
      const unreceipted = new Set(receiptFailed);
      let out = "";
      for (const id of deleted) out += line(`deleted ${id}${unreceipted.has(id) ? "  (receipt not written)" : ""}`);
      for (const s of skipped) out += line(`skipped ${s.threadId}  ${s.code}${s.code === "thread_busy" ? " (a run is executing or waiting; not deleted)" : ""}`);
      out += line(`${deleted.length} deleted, ${skipped.length} skipped${receiptFailed.length > 0 ? `, ${receiptFailed.length} deleted without a receipt` : ""}`);
      if (failure !== undefined) {
        out += line(`batch ${failure.batch} of ${batches} failed: the ${ids.length - (failure.batch - 1) * PRUNE_BATCH} threads in it and after it were not confirmed deleted; list the threads to see which remain`);
      }
      emit(out);
    }
    if (failure !== undefined) { stderr(`error: request_failed: ${human(failure.message)}\n`); return 1; }
    return skipped.length > 0 ? 1 : 0;
  } catch (error) {
    // A named refusal reads as its message; --json keeps its code in front (a path in its next step may run long).
    if (error instanceof ThreadRefusal) { stderr(`error: ${json ? `${error.code}: ` : ""}${human(error.message, 2048)}\n`); return error.exit; }
    const usage = error instanceof UsageError;
    const message = failureText(error);
    stderr(`error: ${usage ? "invalid_request" : "request_failed"}: ${human(message)}\n`);
    return usage ? 2 : 1;
  }
  function spec1(name: string): boolean { return SPECS[name]!.positional === "one"; }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { readTypedAnswer } from "@omega/agent-harness/pasted-input";
