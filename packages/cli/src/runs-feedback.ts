import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import {
  activeProfileConnection, bearerSource, checkIdempotencyKey, jsonLine, readJsonInputFile, readTextInputFile, RemoteError, RemoteStatusError,
  request, selectPair, serverUrl, UsageError, type ConnectionTier
} from "./runs-remote.js";
import { projectAuthFlag } from "./runs-project-auth.js";

/**
 * `omega runs feedback add|list|rm`: the feedback on a Studio run over the studio-run-feedback/1 routes. Every answer
 * carries `protocol: "studio-run-feedback/1"`, which is checked before anything is printed. add is POST
 * /studio/v1/runs/{runId}/feedback (201, `{ protocol, feedback }`), list is GET the same path (200, newest first, `{ protocol,
 * feedback, nextCursor }`), rm is DELETE .../feedback/{feedbackId} (200, `{ protocol, id, runId, deleted: true }`). The
 * server keys add and rm by Idempotency-Key, so every change sends one, `--idempotency-key` or a fresh key, and a lost
 * answer prints it with the command that repeats the change.
 */
export const RUNS_FEEDBACK_USAGE = [
  "omega runs feedback add <runId> --key <key> [--score <number|true|false>] [--value <string|json>] [--comment <text|@file>] [--correction <json|@file>] [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs feedback list <runId> [--key <key>] [--limit <n>] [--all] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs feedback rm <runId> <feedbackId> --yes [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]"
];
export interface RunsFeedbackIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }

const PROTOCOL = "studio-run-feedback/1";
const CAP = 1048576;
const VERBS = ["add", "list", "rm"];
const MAX_TEXT = 10_000, MAX_CORRECTION_BYTES = 65_536, MAX_ITEMS = 10_000, MAX_PAGE_ITEMS = 1_000, MAX_LIMIT = 200;
const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600;
/** The server's feedback key rule: a word of letters, digits and `_ . : -`, 1 to 128 characters, starting with a letter or digit. */
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?![\s\S])/;
const NUMBER_PATTERN = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\s\S])/;

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
/** A run or feedback id: what the server accepts as one path segment, minus the dot segments and control characters. */
function checkId(value: string | undefined, what: string): string {
  requireValue(value !== undefined && value.length > 0 && value.length <= 4096 && value !== "." && value !== ".." && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, value),
    `Invalid ${what} id.`);
  try { encodeURIComponent(value); } catch { throw new UsageError(`Invalid ${what} id.`); }
  return value;
}
function parseJson(source: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(source) as unknown }; } catch { return { ok: false }; }
}
function checkScore(source: string): number | boolean {
  if (source === "true") return true;
  if (source === "false") return false;
  const score = regExpTest(NUMBER_PATTERN, source) ? Number(source) : Number.NaN;
  requireValue(Number.isFinite(score), "--score must be a finite number, true or false.");
  return score;
}
/** `--value`: JSON text, a number or true/false when it parses as one, otherwise the text as written. */
function checkValue(source: string): string | number | boolean {
  const parsed = source.length <= MAX_TEXT + 2 ? parseJson(source) : { ok: false as const };
  const value = parsed.ok ? parsed.value : source;
  requireValue(typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean",
    "--value must be text, a number, true or false.");
  requireValue(typeof value !== "string" || (value.length >= 1 && value.length <= MAX_TEXT), `--value text must be 1 to ${MAX_TEXT} characters.`);
  return value;
}
/** `--comment`: the text as written, `@<file>` read from a file, or `@@...` the text after the first `@` (a literal leading `@`). */
async function checkComment(source: string): Promise<string> {
  const comment = source.startsWith("@@") ? source.slice(1) : source.startsWith("@") ? await readTextInputFile(source.slice(1), "--comment") : source;
  requireValue(comment.length >= 1 && comment.length <= MAX_TEXT, `--comment must be 1 to ${MAX_TEXT} characters.`);
  return comment;
}
async function checkCorrection(source: string): Promise<unknown> {
  let value: unknown;
  if (source.startsWith("@")) value = await readJsonInputFile(source.slice(1), "--correction");
  else {
    requireValue(Buffer.byteLength(source, "utf8") <= CAP, "--correction is over 1 MiB.");
    const parsed = parseJson(source);
    requireValue(parsed.ok, "--correction must hold JSON, such as '{\"answer\": \"The corrected reply.\"}', or @<file>.");
    value = parsed.value;
  }
  requireValue(value !== null, "--correction must not be null.");
  // JSON.stringify writes a number outside the range (1e999) as null, so refuse it anywhere in the value.
  let serialised = "";
  try { serialised = JSON.stringify(value, (_key, item: unknown) => { if (typeof item === "number" && !Number.isFinite(item)) throw new RangeError("number"); return item; }); }
  catch { throw new UsageError("--correction must not hold a number outside the range JSON can write."); }
  requireValue(Buffer.byteLength(serialised, "utf8") <= MAX_CORRECTION_BYTES, "--correction must be at most 64 KiB as JSON.");
  return value;
}
/** A word a POSIX shell (and zsh, where a leading `=` expands to a command path) reads back unchanged, else single-quoted. */
function shellWord(value: string): string { return regExpTest(/^[A-Za-z0-9._:@%+,-][A-Za-z0-9._:@%+=,-]*(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`; }
/** A refusal whose next step repeats the same change with the same Idempotency-Key (the first request is still running). */
class KeyedRefusal extends RemoteError {}
/** An answer whose own `protocol` is not studio-run-feedback/1: after a change, its outcome is unknown. */
class ProtocolMismatch extends RemoteError {}
const IDENTITY_REFUSED = "This server did not accept your identity for run feedback (HTTP 403).";
const NO_ROUTES = "or the server has no run-feedback routes.";
/** The longest repeat command printed whole; a longer one, or one holding characters a terminal would not show, is described. */
const REPEAT_MAX = 8192;
/** The exact command to send this change again with the same Idempotency-Key, or a sentence saying how when it cannot be shown. */
function repeatCommand(args: readonly string[], key: string, keyGiven: boolean): string {
  const command = `omega runs feedback ${args.map(shellWord).join(" ")}${projectAuthFlag(shellWord)}${keyGiven ? "" : ` --idempotency-key ${shellWord(key)}`}`;
  return command.length <= REPEAT_MAX && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, command) ? command
    : `the same command${keyGiven ? "" : ` with --idempotency-key ${shellWord(key)} added`}`;
}
/** One feedback item as the server describes it: an own string id and key, with the protocol marker. */
function validItem(value: unknown): boolean { return text(field(value, "id")) && text(field(value, "key")); }
/**
 * The envelope only: an object whose own `protocol` is studio-run-feedback/1. The items inside are read field by field,
 * and a correction is any JSON Studio stored (it bounds only its serialised size), so its shape is not checked here.
 */
function checkProtocol(answer: unknown): void {
  if (!object(answer)) throw new RemoteError("Invalid feedback response.");
  if (field(answer, "protocol") !== PROTOCOL) throw new ProtocolMismatch(`The server answered with another protocol, not ${PROTOCOL}.`);
}
/** The result of an item: its score, else its value, as the reader typed them. */
function outcome(item: unknown): string {
  const score = field(item, "score"), value = field(item, "value");
  return score !== null && score !== undefined ? String(score) : value !== null && value !== undefined ? String(value) : "";
}

/** `add`, `list` or `rm` (the arguments after `omega runs feedback`); 0 ok, 1 refused or failed, 2 usage error. */
export async function runsFeedbackCommand(args: readonly string[], io: RunsFeedbackIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((chunk: string) => void process.stdout.write(chunk));
  const stderr = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((chunk: string) => void process.stderr.write(chunk));
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Feedback output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Feedback output exceeds 1 MiB; nothing was printed.");
    stdout(out);
  };
  // `sent`: a change's request went out, so a lost answer leaves it unknown. `applied`: a change the server answered
  // with a 2xx and this command checked, so a later refusal to print is about the output only. `repeat`: the
  // next step that repeats a change with its Idempotency-Key, printed after a lost answer.
  let changing = false, sent = false, applied = false, lostHint = "", repeat = "", repeatAfter5xx = "", keyed = true;
  try {
    const verb = args[0];
    requireValue(verb !== undefined && VERBS.includes(verb), `omega runs feedback needs one of: ${VERBS.join(", ")}.`);
    changing = verb !== "list";
    const allowed = ["--server", "--token-file", "--timeout", "--json", ...(changing ? ["--idempotency-key"] : []),
      ...(verb === "add" ? ["--key", "--score", "--value", "--comment", "--correction"] : []),
      ...(verb === "list" ? ["--key", "--limit", "--all"] : []), ...(verb === "rm" ? ["--yes"] : [])];
    const flags = ["--json", "--yes", "--all"];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), `Unknown or repeated option ${arg} for omega runs feedback ${verb}.`);
      const value = flags.includes(arg) ? "true" : args[++i];
      // Free text may begin with two dashes (--comment "-- see above"); only another of this command's options means the value is missing.
      requireValue(value !== undefined && value.length > 0 && !(value.startsWith("--") && allowed.includes(value)), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    const wantsItem = verb === "rm";
    requireValue(positional.length === (wantsItem ? 2 : 1), `omega runs feedback ${verb} needs ${wantsItem ? "<runId> <feedbackId>" : "<runId>"}.`);
    const runId = checkId(positional[0], "run"), itemId = wantsItem ? checkId(positional[1], "feedback") : undefined;
    requireValue(verb !== "rm" || options.has("--yes"), "omega runs feedback rm deletes feedback: pass --yes to confirm.");
    const keyOption = options.get("--key");
    requireValue(verb !== "add" || keyOption !== undefined, "omega runs feedback add needs --key <key>.");
    requireValue(keyOption === undefined || regExpTest(KEY_PATTERN, keyOption),
      "--key must be 1 to 128 letters, digits, or _ . : - characters, starting with a letter or digit.");
    const limitText = options.get("--limit");
    requireValue(limitText === undefined || (regExpTest(/^\d{1,3}(?![\s\S])/, limitText) && Number(limitText) >= 1 && Number(limitText) <= MAX_LIMIT),
      `--limit must be a base-10 integer from 1 to ${MAX_LIMIT}.`);
    const timeoutText = options.get("--timeout");
    requireValue(timeoutText === undefined || (regExpTest(/^\d{1,4}(?![\s\S])/, timeoutText) && Number(timeoutText) >= 1 && Number(timeoutText) <= TIMEOUT_MAX),
      `--timeout must be a base-10 integer from 1 to ${TIMEOUT_MAX}.`);
    const timeoutMs = (timeoutText === undefined ? TIMEOUT_DEFAULT : Number(timeoutText)) * 1000;
    const givenKey = options.get("--idempotency-key");
    checkIdempotencyKey(givenKey);
    const idempotencyKey = changing ? givenKey ?? randomUUID() : undefined;
    // The fields are read and checked before the token is read or any request is made.
    let body: string | undefined;
    if (verb === "add") {
      const scoreText = options.get("--score"), valueText = options.get("--value"), commentText = options.get("--comment"), correctionText = options.get("--correction");
      requireValue(scoreText !== undefined || valueText !== undefined || commentText !== undefined || correctionText !== undefined,
        "omega runs feedback add needs at least one of --score, --value, --comment or --correction.");
      body = JSON.stringify({
        key: keyOption,
        ...(scoreText === undefined ? {} : { score: checkScore(scoreText) }),
        ...(valueText === undefined ? {} : { value: checkValue(valueText) }),
        ...(commentText === undefined ? {} : { comment: await checkComment(commentText) }),
        ...(correctionText === undefined ? {} : { correction: await checkCorrection(correctionText) })
      });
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
    const { raw, tokenFile, source } = selectPair(tiers, changing, "run feedback");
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
    url.pathname = `${path}/studio/v1/runs/${encodeURIComponent(runId)}/feedback${itemId === undefined ? "" : `/${encodeURIComponent(itemId)}`}`;
    const json = options.has("--json");
    // Every answer to a change is final: one request, never repeated. When the answer is lost the change may be in place,
    // and repeating it with the same Idempotency-Key applies it at most once.
    const check = `Check with: omega runs feedback list ${shellWord(runId)} (same connection options).`;
    lostHint = `The server's answer was lost, so the change may have been applied (Idempotency-Key ${idempotencyKey}). ${check}`
      + `${verb === "add" ? " Running add again without this key may create a second feedback item." : ""}`;
    const again = idempotencyKey === undefined ? "" : repeatCommand(args, idempotencyKey, givenKey !== undefined);
    repeat = `to apply it at most once, repeat it with the same key: ${again}`;
    // A 5xx releases the key, so a repeat is a new request.
    repeatAfter5xx = `the server released the key with that error, so a repeat is a new request: check the list first, then repeat only if the change is missing: ${again}`;
    const common = { noun: "Feedback", errorCode: true, timeoutMs, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) } as const;
    const fetchPage = async (cursor: string | undefined): Promise<unknown> => {
      const pageUrl = new URL(url);
      if (keyOption !== undefined) pageUrl.searchParams.set("key", keyOption);
      if (limitText !== undefined) pageUrl.searchParams.set("limit", limitText);
      if (cursor !== undefined) pageUrl.searchParams.set("cursor", cursor);
      return request(pageUrl, token, common);
    };
    sent = changing;
    let answer: unknown;
    try {
      if (verb === "list") {
        answer = await fetchPage(undefined);
        // --all reads every page, newest first, one request each, until the server has no next cursor.
        if (options.has("--all")) {
          const items: unknown[] = [], seen = new Set<string>();
          for (let page = answer;;) {
            checkProtocol(page);
            const rows = field(page, "feedback"), next = field(page, "nextCursor");
            if (!(Array.isArray(rows) && rows.length <= MAX_PAGE_ITEMS && rows.every(validItem) && (next === null || text(next)))) throw new RemoteError("Invalid feedback response.");
            items.push(...rows);
            if (next === null) { answer = { protocol: PROTOCOL, feedback: items, nextCursor: null }; break; }
            if (items.length >= MAX_ITEMS) throw new RemoteError(`Stopped after ${MAX_ITEMS} feedback items with more on the server; nothing was printed. Narrow it with --key, or read pages with --limit and the nextCursor from --json.`);
            if (seen.has(next)) throw new RemoteError("Invalid feedback response: the server repeated a page cursor.");
            seen.add(next);
            page = await fetchPage(next);
          }
        }
      } else if (verb === "add") answer = await request(url, token, { ...common, body: body!, respondAsync: false, acceptStatus: 201 });
      else answer = await request(url, token, { ...common, method: "DELETE" });
    } catch (error) {
      if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
        const code = error.code, detail = error.serverMessage;
        if (error.status === 404) {
          throw new RemoteError(itemId === undefined ? `No run ${runId} on the server, ${NO_ROUTES}` : `No feedback ${itemId} in run ${runId}, no such run, ${NO_ROUTES}`);
        }
        if (error.status === 403 && verb === "add") throw new RemoteError(IDENTITY_REFUSED);
        // Studio's remove answers actor_required for a caller omega serve cannot name, before it looks at the item.
        if (error.status === 403 && verb === "rm") {
          if (code === "actor_required") throw new RemoteError(IDENTITY_REFUSED);
          if (code === "feedback_not_owned") throw new RemoteError(`Only the person who added feedback ${itemId} can remove it (HTTP 403).`);
          throw new RemoteError(`The server refused to remove feedback ${itemId} (HTTP 403${code === undefined ? "" : `, ${code}`}); nothing was changed.`);
        }
        if (error.status === 409 && code === "feedback_limit") throw new RemoteError(`Run ${runId} already has the most feedback items the server keeps (1000).`);
        if (error.status === 409 && code === "idempotency_in_flight") {
          repeat = `wait a moment, then repeat it with the same key to get the first request's answer: ${again}`;
          throw new KeyedRefusal(`A request with Idempotency-Key ${idempotencyKey} is still being handled (HTTP 409, idempotency_in_flight); its change may still be applied.`);
        }
        if (error.status === 422 && code === "idempotency_conflict") {
          throw new RemoteError(`Idempotency-Key ${idempotencyKey} was already used for a different request (HTTP 422, idempotency_conflict); nothing was changed: `
            + "use a new --idempotency-key, or leave it out to send a fresh one.");
        }
        if (error.status === 409 && code === "idempotency_conflict") {
          // The change ran, then its key's reservation had expired or changed. A repeat could apply it again.
          keyed = false;
          lostHint = `The server could not record this change under Idempotency-Key ${idempotencyKey} (HTTP 409, idempotency_conflict), so the change may have been applied. ${check}`;
          throw new Error(lostHint);
        }
        if (error.status === 400 && detail !== undefined) throw new RemoteError(detail);
        throw new RemoteError(`The server refused the request (HTTP ${error.status}${code === undefined ? "" : `, ${code}`})${changing ? "; nothing was changed" : ""}.`);
      }
      throw error;
    }
    checkProtocol(answer);
    if (verb === "list") {
      const rows = field(answer, "feedback"), next = field(answer, "nextCursor");
      if (!(Array.isArray(rows) && rows.length <= MAX_ITEMS && rows.every(validItem) && (next === null || text(next)))) {
        throw new RemoteError("Invalid feedback response.");
      }
      if (json) emit(jsonLine({ feedback: rows, nextCursor: next }, token, redact));
      else {
        const line = (row: unknown) => {
          const result = outcome(row), comment = field(row, "comment"), actor = field(row, "actor"), created = field(row, "createdAt");
          return human([field(row, "id"), field(row, "key"), result === "" ? "-" : result, typeof comment === "string" ? human(comment, 80) : "-",
            typeof actor === "string" ? actor : "-", typeof created === "string" ? created : "-", ...(field(row, "mine") === true ? ["mine"] : [])].join("  "));
        };
        let out = rows.length === 0 ? `(no feedback for run ${human(runId)})\n` : "";
        for (const row of rows) out += `${line(row)}\n`;
        if (next !== null) out += "More feedback exists; use --all to read every page, or --json for the cursor.\n";
        emit(out);
      }
      return 0;
    }
    if (verb === "rm") {
      if (field(answer, "deleted") !== true || field(answer, "id") !== itemId || field(answer, "runId") !== runId) throw new RemoteError("Invalid feedback response.");
      applied = true;
      if (json) emit(jsonLine(answer, token, redact));
      else emit(`${human(`Feedback ${itemId} removed from run ${runId}`)}\n`);
      return 0;
    }
    const saved = field(answer, "feedback");
    if (!validItem(saved)) throw new RemoteError("Invalid feedback response.");
    applied = true;
    if (json) emit(jsonLine(saved, token, redact));
    else {
      const result = outcome(saved);
      emit(`${human(`Feedback ${field(saved, "id")} added to run ${runId}: ${field(saved, "key")}${result === "" ? "" : `=${result}`}`)}\n`);
    }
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
      if (isLostRemote(error)) stderr(`note: ${human((error as RemoteError).message)}\n`);
      if (keyed) stderr(`next: ${wide(error instanceof RemoteStatusError && error.status >= 500 ? repeatAfter5xx : repeat)}\n`);
      return 1;
    }
    stderr(`error: ${human(error instanceof RemoteError ? error.message : "Feedback request failed, timed out, or returned invalid JSON; check the connection and token file.")}\n`);
    return 1;
  }
}
/** An answer that arrived but cannot be trusted (oversize, invalid), which after a change leaves its outcome unknown. */
function isLostRemote(error: unknown): boolean {
  return error instanceof ProtocolMismatch
    || (error instanceof RemoteError && !(error instanceof RemoteStatusError) && regExpTest(/^(Invalid feedback response|Server response exceeds)/, error.message));
}
