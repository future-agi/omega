import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import {
  activeProfileConnection, bearerSource, boundedJson, checkIdempotencyKey, jsonLine, readJsonInputFile, RemoteError, RemoteStatusError, request,
  selectPair, serverUrl, UsageError, type ConnectionTier
} from "./runs-remote.js";
import { projectAuthFlag } from "./runs-project-auth.js";

/**
 * `omega runs memory list|add|update|rm`: a Studio run's memory over the routes in packages/studio/src/routes/memory.ts
 * and memory-write.ts. Their wire shapes are matched exactly: a write body holds only `content`, `tags` and `scope`
 * (add) or `content` and `tags` (update); add and update answer `{ record }` (runs/memory-write.ts:54), rm answers
 * `{ deleted: true }` (:43). Studio's write-key layer keys all three writes (receipts/write-receipts.ts:38-66, applied in
 * http/server.ts): a replay with the same Idempotency-Key within 24 hours answers with the first answer and changes
 * nothing. So every change sends one, --idempotency-key or a fresh key, and a lost answer prints it with the repeat command.
 */
export const RUNS_MEMORY_USAGE = [
  "omega runs memory list <runId> [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs memory add <runId> --value <json|@file> [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs memory update <runId> <recordId> --value <json|@file> [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs memory rm <runId> <recordId> --yes [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]"
];
export interface RunsMemoryIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }

const CAP = 1048576;
const VERBS = ["list", "add", "update", "rm"];
/** The writable scopes of StudioMemoryWriteScope (packages/studio-protocol/src/memory.ts): every scope but "global". */
const WRITE_SCOPES = ["org", "workspace", "agent", "user", "session"];
const MAX_CONTENT = 10_000, MAX_TAGS = 20, MAX_TAG = 64, MAX_RECORDS = 10_000;
const SHOWN_ROWS = 200, TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600;

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
/** A run or record id: what the server accepts as one path segment, minus the dot segments and control characters. */
export function checkId(value: string | undefined, what: string): string {
  requireValue(value !== undefined && value.length > 0 && value.length <= 4096 && value !== "." && value !== ".." && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, value),
    `Invalid ${what} id.`);
  try { encodeURIComponent(value); } catch { throw new UsageError(`Invalid ${what} id.`); }
  return value;
}
function checkTags(tags: unknown): void {
  requireValue(tags === undefined || (Array.isArray(tags) && tags.length <= MAX_TAGS && tags.every((tag) => typeof tag === "string" && tag.length <= MAX_TAG)),
    `--value tags must be a list of up to ${MAX_TAGS} strings of at most ${MAX_TAG} characters.`);
}
/** The create body (memory-write.ts POST): `content` 1 to 10000 characters, `tags`, and a writable `scope`. */
function createBody(value: unknown): Record<string, unknown> {
  requireValue(object(value) && Object.keys(value).every((key) => key === "content" || key === "tags" || key === "scope"),
    "--value must be a JSON object with content, and optionally tags and scope.");
  const content = field(value, "content"), tags = field(value, "tags"), scope = field(value, "scope");
  requireValue(typeof content === "string" && content.trim().length >= 1 && content.length <= MAX_CONTENT, `--value content must be 1 to ${MAX_CONTENT} characters.`);
  checkTags(tags);
  requireValue(scope === undefined || (typeof scope === "string" && WRITE_SCOPES.includes(scope)), `--value scope must be one of ${WRITE_SCOPES.join(", ")}.`);
  return { content, ...(tags === undefined ? {} : { tags }), ...(scope === undefined ? {} : { scope }) };
}
/** The update body (memory-write.ts PATCH): `content` and/or `tags`, at least one. */
function updateBody(value: unknown): Record<string, unknown> {
  requireValue(object(value) && Object.keys(value).length > 0 && Object.keys(value).every((key) => key === "content" || key === "tags"),
    "--value must be a JSON object with content and/or tags.");
  const content = field(value, "content"), tags = field(value, "tags");
  requireValue(content === undefined || (typeof content === "string" && content.length >= 1 && content.length <= MAX_CONTENT), `--value content must be 1 to ${MAX_CONTENT} characters.`);
  checkTags(tags);
  return { ...(content === undefined ? {} : { content }), ...(tags === undefined ? {} : { tags }) };
}
async function readValue(source: string): Promise<unknown> {
  if (source.startsWith("@")) return readJsonInputFile(source.slice(1), "--value");
  requireValue(Buffer.byteLength(source, "utf8") <= CAP, "--value is over 1 MiB.");
  try { return JSON.parse(source) as unknown; } catch { throw new UsageError('--value must hold JSON, such as \'{"content": "Prefers short replies."}\', or @<file>.'); }
}
function validRecord(value: unknown): boolean {
  return text(field(value, "id")) && typeof field(value, "scope") === "string" && typeof field(value, "content") === "string"
    && Array.isArray(field(value, "tags")) && (field(value, "tags") as unknown[]).every((tag) => typeof tag === "string");
}
export function shellWord(value: string): string { return regExpTest(/^[A-Za-z0-9._:@%+=,-]+(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`; }
/** A refusal whose next step repeats the same change with the same Idempotency-Key (the first request is still running). */
class KeyedRefusal extends RemoteError {}
/** The longest repeat command printed whole; a longer one, or one holding characters a terminal would not show, is described. */
const REPEAT_MAX = 8192;
/** The exact command to send this change again with the same Idempotency-Key, or a sentence saying how when it cannot be shown. */
function repeatCommand(args: readonly string[], key: string, keyGiven: boolean): string {
  const command = `omega runs memory ${args.map(shellWord).join(" ")}${projectAuthFlag(shellWord)}${keyGiven ? "" : ` --idempotency-key ${shellWord(key)}`}`;
  return command.length <= REPEAT_MAX && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, command) ? command
    : `the same command${keyGiven ? "" : ` with --idempotency-key ${shellWord(key)} added`}`;
}

/** `list`, `add`, `update` or `rm` (the arguments after `omega runs memory`); 0 ok, 1 refused or failed, 2 usage error. */
export async function runsMemoryCommand(args: readonly string[], io: RunsMemoryIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((chunk: string) => void process.stdout.write(chunk));
  const stderr = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((chunk: string) => void process.stderr.write(chunk));
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Memory output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Memory output exceeds 1 MiB; nothing was printed.");
    stdout(out);
  };
  // `sent`: a change's request went out, so a lost answer leaves it unknown. `applied`: a change the server answered
  // with a 2xx and this command checked, so a later refusal to print is about the output only. `repeat`: the
  // next step that repeats a change with its Idempotency-Key, printed after a lost answer.
  let changing = false, sent = false, applied = false, lostHint = "", repeat = "", repeatAfter5xx = "", keyed = true;
  try {
    const verb = args[0];
    requireValue(verb !== undefined && VERBS.includes(verb), `omega runs memory needs one of: ${VERBS.join(", ")}.`);
    changing = verb !== "list";
    const allowed = ["--server", "--token-file", "--timeout", "--json", ...(changing ? ["--idempotency-key"] : []),
      ...(verb === "add" || verb === "update" ? ["--value"] : []), ...(verb === "rm" ? ["--yes"] : [])];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), `Unknown or repeated option ${arg} for omega runs memory ${verb}.`);
      const value = arg === "--json" || arg === "--yes" ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    const wantsRecord = verb === "update" || verb === "rm";
    requireValue(positional.length === (wantsRecord ? 2 : 1), `omega runs memory ${verb} needs ${wantsRecord ? "<runId> <recordId>" : "<runId>"}.`);
    const runId = checkId(positional[0], "run"), recordId = wantsRecord ? checkId(positional[1], "record") : undefined;
    requireValue(verb !== "rm" || options.has("--yes"), "omega runs memory rm deletes a record: pass --yes to confirm.");
    requireValue(!(verb === "add" || verb === "update") || options.has("--value"), `omega runs memory ${verb} needs --value <json|@file>.`);
    const timeoutText = options.get("--timeout");
    requireValue(timeoutText === undefined || (regExpTest(/^\d{1,4}(?![\s\S])/, timeoutText) && Number(timeoutText) >= 1 && Number(timeoutText) <= TIMEOUT_MAX),
      `--timeout must be a base-10 integer from 1 to ${TIMEOUT_MAX}.`);
    const timeoutMs = (timeoutText === undefined ? TIMEOUT_DEFAULT : Number(timeoutText)) * 1000;
    // Studio's Idempotency-Key rule (threads/idempotency.ts KEY_PATTERN and admitServeKey's reserved forms).
    const givenKey = options.get("--idempotency-key");
    checkIdempotencyKey(givenKey);
    const key = changing ? givenKey ?? randomUUID() : undefined;
    // The value is read and checked before the token is read or any request is made.
    let body: string | undefined;
    if (verb === "add" || verb === "update") {
      const value = await readValue(options.get("--value")!);
      body = JSON.stringify(verb === "add" ? createBody(value) : updateBody(value));
    }
    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    const flagged = options.has("--server") || options.has("--token-file");
    const flagTier: ConnectionTier = { source: "flags", server: options.get("--server"), file: options.get("--token-file") };
    const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
    // A change reads only an explicit flag pair or the environment pair, never the active profile.
    let tiers: ConnectionTier[] = flagged ? [flagTier] : [envTier], profileHomes: Awaited<ReturnType<typeof activeProfileConnection>>["profileHomes"] = [];
    if (!flagged && envServer === undefined && !changing) {
      const profile = activeProfileConnection(envFile === undefined);
      profileHomes = profile.profileHomes;
      const connection = profile.connection;
      tiers = [envTier, { source: "profile", server: connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined,
        file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined }];
    }
    const { raw, tokenFile, source } = selectPair(tiers, changing, "memory");
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    const path = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1$/, "");
    url.pathname = `${path}/studio/v1/runs/${encodeURIComponent(runId)}/memory${recordId === undefined ? "" : `/${encodeURIComponent(recordId)}`}`;
    const json = options.has("--json");
    // Every answer to a change is final: one request, never repeated. When the answer is lost the change may be in place,
    // and repeating it with the same Idempotency-Key applies it at most once.
    const check = `Check with: omega runs memory list ${shellWord(runId)} (same connection options).`;
    lostHint = `The server's answer was lost, so the change may have been applied (Idempotency-Key ${key}). ${check}`
      + `${verb === "add" ? " Running add again without this key may create a second record." : ""}`;
    const again = key === undefined ? "" : repeatCommand(args, key, givenKey !== undefined);
    repeat = `to apply it at most once, repeat it with the same key: ${again}`;
    // A 5xx releases the key (write-receipts.ts abandons the reservation on any error), so a repeat is a new request.
    repeatAfter5xx = `the server released the key with that error, so a repeat is a new request: check the list first, then repeat only if the change is missing: ${again}`;
    const common = { noun: "Memory", errorCode: true, timeoutMs, ...(key === undefined ? {} : { idempotencyKey: key }) } as const;
    let answer: unknown;
    sent = changing;
    try {
      if (verb === "list") answer = await request(url, token, common);
      else if (verb === "add") answer = await request(url, token, { ...common, body: body!, respondAsync: false, acceptStatus: 201 });
      else if (verb === "update") answer = await request(url, token, { ...common, body: body!, method: "PATCH" });
      else answer = await request(url, token, { ...common, method: "DELETE" });
    } catch (error) {
      if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
        const code = error.code;
        if (error.status === 404) throw new RemoteError(recordId === undefined ? `No run ${runId} on the server.` : `No memory record ${recordId} in run ${runId}, or no such run.`);
        if (code === "memory_unavailable") throw new RemoteError(`Run ${runId} does not expose a memory store on this server (HTTP ${error.status}).`);
        if (error.status === 409 && code === "idempotency_in_flight") {
          repeat = `wait a moment, then repeat it with the same key to get the first request's answer: ${again}`;
          throw new KeyedRefusal(`A request with Idempotency-Key ${key} is still being handled (HTTP 409, idempotency_in_flight); its change may still be applied.`);
        }
        if (error.status === 422 && code === "idempotency_conflict") {
          throw new RemoteError(`Idempotency-Key ${key} was already used for a different request (HTTP 422, idempotency_conflict); nothing was changed: `
            + "use a new --idempotency-key, or leave it out to send a fresh one.");
        }
        if (error.status === 409 && code === "idempotency_conflict") {
          // write-keys.ts complete(): the write ran, then its key's reservation had expired or changed. A repeat could apply it again.
          keyed = false;
          lostHint = `The server could not record this change under Idempotency-Key ${key} (HTTP 409, idempotency_conflict), so the change may have been applied. ${check}`;
          throw new Error(lostHint);
        }
        if (verb === "add" && error.status === 400 && code === "invalid_request") {
          throw new RemoteError(`The server refused the value (HTTP 400, invalid_request); nothing was changed. The scope (default session) must be one this run can write: `
            + `see writableScopes in omega runs memory list ${shellWord(runId)} --json.`);
        }
        throw new RemoteError(`The server refused the request (HTTP ${error.status}${code === undefined ? "" : `, ${code}`}); nothing was changed.`);
      }
      throw error;
    }
    if (!boundedJson(answer)) throw new RemoteError("Invalid memory response.");
    if (verb === "list") {
      if (field(answer, "available") === false) {
        const reason = field(answer, "reason");
        throw new RemoteError(`Memory is unavailable for run ${runId}${text(reason) ? `: ${reason}` : "."}`);
      }
      const records = field(answer, "records");
      if (!(field(answer, "available") === true && Array.isArray(records) && records.length <= MAX_RECORDS && records.every(validRecord))) throw new RemoteError("Invalid memory response.");
      if (json) emit(jsonLine(answer, token, redact));
      else {
        const line = (row: unknown) => human(`${field(row, "id")}  ${String(field(row, "scope")).padEnd(9)}  ${(field(row, "tags") as string[]).map((tag) => `#${tag}`).join(" ")}  ${field(row, "content")}`);
        let out = records.length === 0 ? `(no memory records for run ${human(runId)})\n` : "";
        for (let i = 0; i < records.length && i < SHOWN_ROWS; i++) out += `${line(records[i])}\n`;
        if (records.length > SHOWN_ROWS) out += `${records.length - SHOWN_ROWS} more records; use --json.\n`;
        emit(out);
      }
      return 0;
    }
    if (verb === "rm") {
      // The delete answer (runs/memory-write.ts:43): { deleted: true }. Anything else leaves the change unknown.
      if (field(answer, "deleted") !== true) throw new RemoteError("Invalid memory response.");
      applied = true;
      if (json) emit(jsonLine({ removed: recordId, response: answer }, token, redact));
      else emit(`${human(`removed ${recordId}`)}\n`);
      return 0;
    }
    // The add and update answer (runs/memory-write.ts:54, routes/memory-write.ts:21,36): { record: {...} }, read as an own field.
    const saved = field(answer, "record");
    if (!validRecord(saved)) throw new RemoteError("Invalid memory response.");
    applied = true;
    if (json) emit(jsonLine(answer, token, redact));
    else emit(`${human(`${verb === "add" ? "created" : "updated"} ${field(saved, "id")}  ${field(saved, "scope")}`)}\n`);
    return 0;
  } catch (error) {
    const wide = (s: string) => human(s, REPEAT_MAX + 512);
    if (error instanceof UsageError) { stderr(`error: ${human(error.message)}\n`); return 2; }
    // Once the server answered a change and its answer checked out, a later refusal to print (bearer, oversize) is about the output only.
    if (applied) {
      stderr(`error: ${human(`The change was applied (HTTP 2xx), but its output was withheld: ${error instanceof RemoteError ? error.message : "it could not be printed."}`)}\n`);
      return 1;
    }
    // A plain refusal: a 3xx or 4xx the server answered, or a check before anything was sent.
    if (error instanceof RemoteError && !(error instanceof RemoteStatusError && error.status >= 500) && !isLostRemote(error)) {
      stderr(`error: ${human(error.message)}\n`);
      if (error instanceof KeyedRefusal) stderr(`next: ${wide(repeat)}\n`);
      return 1;
    }
    // After a change was sent, anything else (no answer, a timeout, a 5xx, an answer that cannot be trusted) leaves it unknown.
    if (changing && sent) {
      stderr(`error: ${human(lostHint)}\n`);
      if (keyed) stderr(`next: ${wide(error instanceof RemoteStatusError && error.status >= 500 ? repeatAfter5xx : repeat)}\n`);
      return 1;
    }
    stderr(`error: ${human(error instanceof RemoteError ? error.message : "Memory request failed, timed out, or returned invalid JSON; check the connection and token file.")}\n`);
    return 1;
  }
}
/** An answer that arrived but cannot be trusted (oversize, invalid), which after a change leaves its outcome unknown. */
function isLostRemote(error: unknown): boolean {
  return error instanceof RemoteError && !(error instanceof RemoteStatusError) && regExpTest(/^(Invalid memory response|Server response exceeds)/, error.message);
}
