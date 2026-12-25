import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { LocalOnlyError, localOnlyFetch, maskKnownSecretSpellings, secretValueSpellingsOf } from "@omega/core";
import { credentialOriginUrl } from "./store-environment.js";
import { serverUrl } from "./runs-remote.js";
import { cutForDisplay } from "./display-cut.js";
import { captureProfileRequester, loadProfileRegistry, profileConnection, profileHome, type ProfileConnection } from "./chat/profiles.js";
import { ProfileTokenFileError, readProfileTokenFile, type ProfileTokenHome } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";

export interface ThreadsCommandIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }
export const THREADS_COMMAND_USAGE = [
  "omega threads list [--limit <n>] [--json] [--server <url>] [--token-file <path>]",
  "omega threads get <threadId> [--json] [--server <url>] [--token-file <path>]",
  "omega threads count [--json] [--server <url>] [--token-file <path>]"
];
const CAP = 1048576;
class UsageError extends Error {}
class RemoteError extends Error {}
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function identifier(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function count(value: unknown): boolean { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function date(value: unknown): boolean { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function validThread(value: unknown): boolean {
  const status = field(value, "status");
  return identifier(field(value, "id")) && typeof field(value, "name") === "string"
    && typeof status === "string" && ["idle", "busy", "waiting", "paused", "interrupted", "error"].includes(status)
    && count(field(value, "runCount")) && Array.isArray(field(value, "runs")) && object(field(value, "metadata"))
    && date(field(value, "createdAt")) && date(field(value, "updatedAt"));
}
function summary(value: unknown): unknown {
  return { id: field(value, "id"), status: field(value, "status"), createdAt: field(value, "createdAt"),
    updatedAt: field(value, "updatedAt"), metadataKeys: Object.keys(field(value, "metadata") as Record<string, unknown>) };
}
function validate(answer: unknown, action: string, target: string | undefined): void {
  const threads = field(answer, "threads"), next = field(answer, "nextOffset"), total = field(answer, "total");
  const valid = action === "get" ? validThread(answer) && field(answer, "id") === target
    : Array.isArray(threads) && threads.every(validThread) && count(total) && (total as number) >= threads.length
      && ((total === threads.length && next === null) || ((total as number) > threads.length && threads.length > 0 && next === threads.length));
  if (!valid) throw new RemoteError("Invalid thread response.");
}
function redactValue(value: unknown, spellings: readonly string[]): unknown {
  const redact = (text: string) => maskKnownSecretSpellings(text, spellings);
  return typeof value === "string" ? redact(value) : Array.isArray(value) ? value.map((item) => redactValue(item, spellings))
    : object(value) ? Object.fromEntries(Object.keys(value).map((key) => [redact(key), redactValue(field(value, key), spellings)]))
    : typeof value === "number" && redact(String(value)) !== String(value) ? "[redacted]" : value;
}
function jsonLine(value: unknown, spellings: readonly string[]): string {
  try {
    // Keep JSON valid and one line while escaping terminal controls, bidi marks and separators.
    const text = regExpReplace(JSON.stringify(redactValue(value, spellings)), /[\p{C}\p{Zl}\p{Zp}]/gu,
      (ch) => [...ch].map((part) => part.length === 1 ? `\\u${part.charCodeAt(0).toString(16).padStart(4, "0")}`
        : `\\u${part.charCodeAt(0).toString(16)}\\u${part.charCodeAt(1).toString(16)}`).join(""));
    if (Buffer.byteLength(text) > CAP) throw new RemoteError("Thread output exceeds 1 MiB.");
    // Never splice plaintext replacements into JSON escapes. Withhold any serialization-only match.
    if (maskKnownSecretSpellings(text, spellings) !== text) throw new RemoteError("Thread output cannot be safely encoded.");
    return `${text}\n`;
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError("Thread output cannot be safely encoded.");
  }
}

async function request(url: URL, token: string): Promise<unknown> {
  try {
    // This signal remains attached while reading the body, not just until headers arrive.
    const response = await localOnlyFetch(fetch, "A remote Omega server")(url, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "manual", signal: AbortSignal.timeout(30000) });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new RemoteError([301, 302, 303, 307, 308].includes(response.status) ? "Thread redirects are refused." : `Thread server returned HTTP ${response.status}.`);
    }
    const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
    if (reader) try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > CAP) { await reader.cancel(); throw new RemoteError("Server response exceeds 1 MiB."); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof RemoteError) throw error; if (error instanceof LocalOnlyError) throw new RemoteError(error.message);
    throw new RemoteError("Thread request failed, timed out, or returned invalid JSON.");
  }
}

// Resolve a whole tier before any token read or request. A complete higher pair ignores lower tiers.
function matchedConnection(flags: readonly [string | undefined, string | undefined],
  environment: readonly [string | undefined, string | undefined], profile: ProfileConnection | undefined
): { server: string; tokenFile: string; profile: boolean } {
  const profilePair = [profile !== undefined && Object.hasOwn(profile, "studioServer") ? ownField(profile, "studioServer") : undefined,
    profile !== undefined && Object.hasOwn(profile, "tokenFile") ? ownField(profile, "tokenFile") : undefined] as const;
  const tier = flags.some((value) => value !== undefined) ? flags : environment.some((value) => value !== undefined) ? environment : profilePair;
  const [server, tokenFile] = tier;
  requireValue(server && tokenFile, "Use matched pairs: --server and --token-file, or OMEGA_THREADS_SERVER and OMEGA_THREADS_TOKEN_FILE, or the active profile server and token. Do not mix sources.");
  return { server, tokenFile, profile: tier === profilePair };
}

export async function threadsCommand(args: readonly string[], io: ThreadsCommandIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? ownField(io, "stdout") : undefined) ?? ((text: string) => void process.stdout.write(text));
  const stderr = (Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined) ?? ((text: string) => void process.stderr.write(text));
  let spellings: readonly string[] = [];
  const redact = (text: string) => maskKnownSecretSpellings(text, spellings);
  const human = (text: string, width = 320) => redact(cutForDisplay(printable(redact(text)), width));
  const out = stdout;
  const delimiter = args.indexOf("--"), optionArgs = delimiter < 0 ? args : args.slice(0, delimiter);
  if (!args.length || args[0] === "help" || optionArgs.includes("--help") || optionArgs.includes("-h")) {
    out(`${THREADS_COMMAND_USAGE.join("\n")}\nConnection precedence uses matched pairs: flags, then OMEGA_THREADS_SERVER and OMEGA_THREADS_TOKEN_FILE, then the active profile server and token. A partial chosen pair fails; sources are never mixed. Complete higher pairs ignore lower tiers. Requests time out after 30 s. Limit: 1-200. count sends one list request with limit=1 and prints the server's total ({"count": n} with --json); like list it takes no filters. Only the first server page is read; --offset is not supported. Human output shows at most 50 threads; JSON is bounded to 1 MiB.\n`); return 0;
  }
  try {
    const action = args[0]!;
    requireValue(["list", "get", "count"].includes(action), "Unknown threads action.");
    const allowed = ["--server", "--token-file", "--json", ...(action === "list" ? ["--limit"] : [])];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") { positional.push(...args.slice(i + 1)); break; }
      if (!arg.startsWith("-") || (action === "get" && positional.length === 0 && !arg.startsWith("--"))) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), "Unknown or repeated option.");
      const value = arg === "--json" ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    requireValue(positional.length === (action === "get" ? 1 : 0), "Wrong number of arguments.");
    const target = Object.hasOwn(positional, 0) ? positional[0] : undefined;
    requireValue(action !== "get" || identifier(target), "Thread ID must be nonempty.");
    let encodedTarget = "";
    if (action === "get") {
      // WHATWG URL normalizes dot-only segments even when their dots are percent-encoded.
      requireValue(target !== "." && target !== "..", "This thread ID cannot be transported as a URL segment.");
      try { encodedTarget = encodeURIComponent(target!); } catch { throw new UsageError("This thread ID cannot be transported as a URL segment."); }
    }
    const limit = options.get("--limit");
    requireValue(limit === undefined || (regExpTest(/^[0-9]+(?![\s\S])/, limit) && Number(limit) >= 1 && Number(limit) <= 200), "Invalid --limit: use an integer from 1 to 200.");
    const flags = [options.get("--server"), options.get("--token-file")] as const;
    const environment = [Object.hasOwn(process.env, "OMEGA_THREADS_SERVER") ? ownField(process.env, "OMEGA_THREADS_SERVER") : undefined,
      Object.hasOwn(process.env, "OMEGA_THREADS_TOKEN_FILE") ? ownField(process.env, "OMEGA_THREADS_TOKEN_FILE") : undefined] as const;
    let connection: ProfileConnection | undefined;
    let profileHomes: ProfileTokenHome[] = [];
    if ([...flags, ...environment].every((value) => value === undefined)) {
      const env = { ...process.env }, requester = captureProfileRequester(env);
      // Unknown profiles have no fallback, but must not break an explicit connection.
      try { connection = profileConnection(env, requester.name, requester); } catch { connection = undefined; }
      if (connection !== undefined && Object.hasOwn(connection, "tokenFile")) {
        const names = new Set(["default", requester.name]);
        for (const record of loadProfileRegistry(env).profiles) {
          const name = Object.hasOwn(record, "name") ? ownField(record, "name") : undefined;
          if (typeof name === "string") names.add(name.toLowerCase());
        }
        profileHomes = [...names].map((name) => ({ home: profileHome(env, name), active: name === requester.name, isDefault: name === "default" }));
      }
    }
    const selected = matchedConnection(flags, environment, connection);
    let url: URL;
    try { url = credentialOriginUrl(selected.server, true); } catch { throw new UsageError("Invalid thread server URL: use an unambiguous HTTP(S) authority without credentials, query or fragment."); }
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
    requireValue(url.protocol === "https:" || (url.protocol === "http:" && loopback), "Server must use HTTPS (HTTP only on loopback), without credentials, query or fragment.");
    // The same written-authority check as omega runs: refuse an authority the URL parser would repair (127.1, :443, IDNA case).
    try { serverUrl(selected.server); } catch { throw new UsageError("Invalid thread server URL: use an unambiguous HTTP(S) authority without credentials, query or fragment."); }
    let candidate: string;
    try {
      candidate = (selected.profile ? await readProfileTokenFile(selected.tokenFile, { profileHomes }) : await readFile(selected.tokenFile, "utf8")).trim();
    } catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (!selected.profile && isUnreadableTokenFile(error)) {
        throw new UsageError(unreadableTokenFileMessage(flags.some((value) => value !== undefined) ? "--token-file" : "OMEGA_THREADS_TOKEN_FILE"));
      }
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, candidate), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    const token = candidate;
    spellings = secretValueSpellingsOf(token);
    const base = regExpReplace(url.pathname, /\/+$/, "");
    const collection = `${base.endsWith("/studio/v1") ? base : `${base}/studio/v1`}/threads`;
    url.pathname = action === "get" ? `${collection}/${encodedTarget}` : collection;
    if (action === "count") {
      // The SDK's threads.count: one first-page request with limit=1, answered by its total.
      url.searchParams.set("limit", "1");
      const total = field(await request(url, token), "total");
      if (!count(total)) throw new RemoteError("Thread server returned an invalid response: total must be a non-negative safe integer.");
      out(options.has("--json") ? jsonLine({ count: total }, spellings) : `${total as number}\n`);
      return 0;
    }
    if (limit !== undefined) url.searchParams.set("limit", limit);
    const answer = await request(url, token);
    validate(answer, action, target);
    // Never expose names, runs, metadata values or arbitrary server fields.
    const threads: unknown[] = [];
    if (action === "list") for (const item of field(answer, "threads") as unknown[]) {
      if (limit !== undefined && threads.length >= Number(limit)) break;
      threads.push(summary(item));
    }
    // Lists start at offset zero; resume at the first row discarded by the client limit.
    const nextOffset = action === "list" && threads.length < (field(answer, "threads") as unknown[]).length
      ? threads.length : field(answer, "nextOffset");
    const output = action === "list" ? { threads, total: field(answer, "total"), nextOffset } : summary(answer);
    if (options.has("--json")) out(jsonLine(output, spellings));
    else if (action === "list") {
      // Render the whole bounded display before writing, so a refused row leaves stdout empty.
      const via = flags.some((value) => value !== undefined) ? "flags" : selected.profile ? "profile" : "environment";
      out(listTable(threads, field(answer, "total") as number, field(answer, "nextOffset") !== null,
        { via, server: selected.server, tokenFile: selected.tokenFile }, redact, human));
    } else out(`${human(jsonLine(output, spellings).trimEnd())}\n`);
    return 0;
  } catch (error) {
    const usage = error instanceof UsageError;
    const message = usage || error instanceof RemoteError ? error.message : "Thread request, response, filesystem or output operation failed.";
    stderr(`error: ${usage ? "invalid_request" : "request_failed"}: ${human(message)}\n`);
    return usage ? 2 : 1;
  }
}

// The human `threads list` lives below threadsCommand so the line numbers the docs cite above stay put.

/** The connection a list ran over: the flag pair as given, the OMEGA_THREADS pair, or the active profile. */
interface ListConnection { readonly via: "flags" | "environment" | "profile"; readonly server: string; readonly tokenFile: string }

/** A value as one shell word: bare when it holds only plain characters, else single-quoted (as `omega threads state` prints it). */
function shellWord(value: string): string {
  return regExpTest(/^[A-Za-z0-9_\/.:@%+=,~-]+(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`;
}

/**
 * A next-step command over the connection the list used, as the threads admin commands print theirs: the flag pair as
 * given, the OMEGA_THREADS pair by name, a profile bare. A write never uses a profile, so after a profile read it names
 * the profile's server and asks for the token file.
 */
function nextStep(command: string, connection: ListConnection, write: boolean): string {
  if (connection.via === "flags") return `${command} --server ${shellWord(connection.server)} --token-file ${shellWord(connection.tokenFile)}`;
  if (connection.via === "environment") return `${command} (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)`;
  return write ? `${command} --server ${shellWord(connection.server)} --token-file <path>` : command;
}

/** A server time to the second, in UTC with a Z (the server's fraction of a second is dropped). */
function toSecond(value: unknown): string {
  return regExpReplace(new Date(Date.parse(String(value))).toISOString(), /\.\d+Z(?![\s\S])/, "Z");
}

/**
 * `omega threads list` without --json: a THREAD, STATUS, CREATED, METADATA table of at most 50 rows (METADATA names the
 * metadata keys, never their values), then how many threads it shows and the command that shows one thread. An empty
 * list names the server and the command that creates a thread. A row is cut at 320 characters; a command line is
 * never cut: one too long for 2048 characters is described instead.
 */
function listTable(rows: readonly unknown[], total: number, morePages: boolean, connection: ListConnection,
  redact: (text: string) => string, human: (text: string, width?: number) => string): string {
  const command = (lead: string, text: string, instead: string) => `${human(lead.length + text.length <= 2048 ? `${lead}${text}` : instead, 2048)}\n`;
  if (rows.length === 0) {
    return `${human(`No threads on ${connection.server}.`)}\n`
      + command("Create one with: ", nextStep("omega threads create", connection, true), "Create one with omega threads create and the same --server and --token-file.");
  }
  const clean = (text: string) => printable(redact(text));
  const shown = rows.filter((_, index) => index < 50);
  const cells = shown.map((row) => {
    const keys = field(row, "metadataKeys") as string[];
    return [clean(String(field(row, "id"))), clean(String(field(row, "status"))), toSecond(field(row, "createdAt")),
      keys.length === 0 ? "-" : keys.map(clean).join(", ")];
  });
  // A very long id is printed whole on its own row rather than pushing every row into the 320-character cut.
  const idWidth = Math.min(64, Math.max("THREAD".length, ...cells.map((cell) => cell[0]!.length)));
  const statusWidth = Math.max("STATUS".length, ...cells.map((cell) => cell[1]!.length));
  const row = (cell: readonly string[]) => `${cell[0]!.padEnd(idWidth)}  ${cell[1]!.padEnd(statusWidth)}  ${cell[2]!.padEnd(20)}  ${cell[3]!}`;
  let out = `${row(["THREAD", "STATUS", "CREATED", "METADATA"])}\n`;
  for (const cell of cells) out += `${human(row(cell))}\n`;
  if (rows.length > shown.length) out += `${rows.length - shown.length} more threads; use --json.\n`;
  if (morePages) out += "Additional server pages exist; this command reads only the first page.\n";
  const count = shown.length === total ? `${total} thread${total === 1 ? "" : "s"}` : `Showing ${shown.length} of ${total} threads`;
  return out + command(`${count} · details: `, nextStep("omega threads state <threadId>", connection, false),
    `${count} · details: omega threads state <threadId>, with the same connection.`);
}
