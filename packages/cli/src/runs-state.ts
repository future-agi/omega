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
 * `omega runs state | checkpoints | fork`: a Studio run's state, state history and time-travel fork over the routes in
 * packages/studio/src: GET /runs/{id}/state (routes/state.ts, answer = threads/history-view.ts runState), GET
 * /runs/{id}/checkpoints/{checkpointId} (answer `{ runId, threadId, checkpoint }`), GET /runs/{id}/checkpoints?limit&before
 * (history-view.ts historyPage: `{ order, items, before }`, newest first, limit 1 to 200, `before` = the cursor to pass next, or
 * null) and POST /runs/{id}/fork (fork/routes.ts: body `{ checkpointId, patch?, ... }`, answer `{ run, plan }`, 202 with
 * Prefer: respond-async, 201 without). The state route takes no checkpoint parameter, so `state --checkpoint` reads the
 * checkpoint route. The fork body has no `input` field: its edit field is `patch` (an operation list or `{ nodes, state }`),
 * which is what `--input` sends. `--acknowledge-drift` sends `acknowledgeDrift: true` (studio-protocol fork.ts
 * parseStudioForkRequest), which fork/fork-plan.ts needs when the entry's code changed since the run (409
 * drift_not_acknowledged otherwise). fork keys its write with an Idempotency-Key as `runs memory` does.
 */
export const RUNS_STATE_USAGE = [
  "omega runs state <runId> [--checkpoint <id>] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs checkpoints <runId> [--limit <n>] [--all] [--before <checkpointId>] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs fork <runId> --checkpoint <id> [--input <json|@file>] [--acknowledge-drift] [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]"
];
export const RUNS_STATE_VERBS = ["state", "checkpoints", "fork"];
export interface RunsStateIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }

const CAP = 1048576, LISTING_CAP = 64 * 1048576, MAX_ROWS = 10_000, PAGE_MAX = 200;
const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600;

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function names(value: unknown): value is string[] { return Array.isArray(value) && value.every((item) => typeof item === "string"); }
/** A run or checkpoint id: what the server accepts as one path segment, minus the dot segments and control characters. */
function checkId(value: string | undefined, what: string): string {
  requireValue(value !== undefined && value.length > 0 && value.length <= 4096 && value !== "." && value !== ".." && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, value),
    `Invalid ${what} id.`);
  try { encodeURIComponent(value); } catch { throw new UsageError(`Invalid ${what} id.`); }
  return value;
}
/** One POSIX shell word; a leading `=` is quoted too, since zsh expands `=word` to a command path. */
function shellWord(value: string): string { return regExpTest(/^[A-Za-z0-9._:@%+,-][A-Za-z0-9._:@%+=,-]*(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`; }
/** The `--input` value: a patch for the fork, `[operation, ...]` or `{ nodes?, state? }`; the server checks each operation. */
async function readPatch(source: string): Promise<unknown> {
  let value: unknown;
  if (source.startsWith("@")) value = await readJsonInputFile(source.slice(1), "--input");
  else {
    requireValue(Buffer.byteLength(source, "utf8") <= CAP, "--input is over 1 MiB.");
    try { value = JSON.parse(source) as unknown; } catch { throw new UsageError("--input must hold JSON, such as '{\"state\": [{\"channel\": \"topic\", \"update\": \"gardening\"}]}', or @<file>."); }
  }
  // A value that is not a patch is most often the new input itself, typed as `omega runs create --input` takes it: say the
  // operation that replaces the input step's whole output (the step's id is in omega runs checkpoints).
  requireValue(Array.isArray(value) || (object(value) && Object.keys(value).every((key) => key === "nodes" || key === "state")),
    "--input is the fork's patch (an operation list, or an object with nodes and/or state lists), not the new input. For a new input, "
      + "replace the input step's output: --input '[{\"nodeId\": \"input\", \"op\": \"replace\", \"path\": \"\", \"value\": <new input>}]' (step ids: omega runs checkpoints).");
  return value;
}
/** A refusal whose next step repeats the fork with the same Idempotency-Key (still running, or waiting for a confirmation). */
class KeyedRefusal extends RemoteError {}
const REPEAT_MAX = 8192;
/** The command to repeat: the given arguments, then `added`, then the key when the reader did not give one. */
function repeatCommand(args: readonly string[], key: string, keyGiven: boolean, added: readonly string[] = []): string {
  const extra = [...added, ...(keyGiven ? [] : ["--idempotency-key", key])].map(shellWord).join(" ");
  const command = `omega runs ${[...args, ...added].map(shellWord).join(" ")}${projectAuthFlag(shellWord)}${keyGiven ? "" : ` --idempotency-key ${shellWord(key)}`}`;
  return command.length <= REPEAT_MAX && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, command) ? command
    : `the same command${extra.length === 0 ? "" : ` with ${extra} added`}`;
}
function validCheckpoint(value: unknown): boolean {
  return text(field(value, "id")) && typeof field(value, "superstep") === "number" && text(field(value, "createdAt"))
    && names(field(value, "nextNodeIds")) && object(field(value, "state"));
}
function validPage(value: unknown): boolean {
  const items = field(value, "items"), before = field(value, "before");
  return Array.isArray(items) && items.length <= PAGE_MAX && items.every((row) => validCheckpoint(field(row, "checkpoint")))
    && (before === null || text(before));
}
/** The top-level keys whose value differs from the older checkpoint's (a removed key is marked), as the one-line summary. */
function changedKeys(state: Record<string, unknown>, older: Record<string, unknown> | undefined): string {
  const keys = Object.keys(state);
  if (older === undefined) return `keys: ${keys.join(", ")}`;
  const changed = keys.filter((key) => !Object.hasOwn(older, key) || JSON.stringify(field(older, key)) !== JSON.stringify(field(state, key)));
  const removed = Object.keys(older).filter((key) => !Object.hasOwn(state, key)).map((key) => `-${key}`);
  const all = [...changed, ...removed];
  return all.length === 0 ? "(no change)" : all.join(", ");
}

/** `state`, `checkpoints` or `fork` (the arguments after `omega runs`); 0 ok, 1 refused or failed, 2 usage error. */
export async function runsStateCommand(args: readonly string[], io: RunsStateIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((chunk: string) => void process.stdout.write(chunk));
  const stderr = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((chunk: string) => void process.stderr.write(chunk));
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined, outputCap = CAP;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  /** A block that keeps its line breaks (the values): masked and cleaned line by line, never cut. */
  const block = (s: string) => redact(maskForDisplay(s)).split("\n").map(printable).join("\n");
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > outputCap) throw new RemoteError(`Output exceeds ${outputCap / 1048576} MiB; nothing was printed.`);
    stdout(out);
  };
  // `sent`: the fork's request went out, so a lost answer leaves it unknown. `applied`: the server answered with a 2xx that
  // this command checked, so a later refusal to print is about the output only.
  let changing = false, sent = false, applied = false, lostHint = "", repeat = "", repeatAfter5xx = "";
  try {
    const verb = args[0];
    requireValue(verb !== undefined && RUNS_STATE_VERBS.includes(verb), `omega runs needs one of: ${RUNS_STATE_VERBS.join(", ")}.`);
    changing = verb === "fork";
    const allowed = ["--server", "--token-file", "--timeout", "--json",
      ...(verb === "state" ? ["--checkpoint"] : []),
      ...(verb === "checkpoints" ? ["--limit", "--before", "--all"] : []),
      ...(verb === "fork" ? ["--checkpoint", "--input", "--acknowledge-drift", "--idempotency-key"] : [])];
    const switches = ["--json", "--all", "--acknowledge-drift"];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), `Unknown or repeated option ${arg} for omega runs ${verb}.`);
      const value = switches.includes(arg) ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    requireValue(positional.length === 1, `omega runs ${verb} needs <runId>.`);
    const runId = checkId(positional[0], "run");
    const checkpointText = options.get("--checkpoint");
    const checkpointId = checkpointText === undefined ? undefined : checkId(checkpointText, "checkpoint");
    requireValue(verb !== "fork" || checkpointId !== undefined, "omega runs fork needs --checkpoint <id>: the checkpoint to fork from (see omega runs checkpoints).");
    const timeoutText = options.get("--timeout");
    requireValue(timeoutText === undefined || (regExpTest(/^\d{1,4}(?![\s\S])/, timeoutText) && Number(timeoutText) >= 1 && Number(timeoutText) <= TIMEOUT_MAX),
      `--timeout must be a base-10 integer from 1 to ${TIMEOUT_MAX}.`);
    const timeoutMs = (timeoutText === undefined ? TIMEOUT_DEFAULT : Number(timeoutText)) * 1000;
    const limitText = options.get("--limit"), all = options.has("--all");
    requireValue(limitText === undefined || (regExpTest(/^\d{1,3}(?![\s\S])/, limitText) && Number(limitText) >= 1 && Number(limitText) <= PAGE_MAX),
      `--limit must be a base-10 integer from 1 to ${PAGE_MAX}.`);
    const beforeText = options.get("--before"), before = beforeText === undefined ? undefined : checkId(beforeText, "checkpoint");
    const givenKey = options.get("--idempotency-key");
    checkIdempotencyKey(givenKey);
    const key = changing ? givenKey ?? randomUUID() : undefined;
    // The patch is read and checked before the token is read or any request is made.
    const patch = verb === "fork" && options.has("--input") ? await readPatch(options.get("--input")!) : undefined;
    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    const flagged = options.has("--server") || options.has("--token-file");
    const flagTier: ConnectionTier = { source: "flags", server: options.get("--server"), file: options.get("--token-file") };
    const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
    // A fork reads only an explicit flag pair or the environment pair, never the active profile.
    let tiers: ConnectionTier[] = flagged ? [flagTier] : [envTier], profileHomes: Awaited<ReturnType<typeof activeProfileConnection>>["profileHomes"] = [];
    if (!flagged && envServer === undefined && !changing) {
      const profile = activeProfileConnection(envFile === undefined);
      profileHomes = profile.profileHomes;
      const connection = profile.connection;
      tiers = [envTier, { source: "profile", server: connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined,
        file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined }];
    }
    const { raw, tokenFile, source } = selectPair(tiers, changing, "a run");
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
    const base = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1$/, "");
    const runPath = `${base}/studio/v1/runs/${encodeURIComponent(runId)}`;
    const json = options.has("--json");
    const common = { noun: "Run", errorMessage: true, timeoutMs } as const;
    const refusedLine = (error: RemoteStatusError, what: string): string => {
      const said = error.serverMessage === undefined ? "" : `: ${error.serverMessage}`;
      return `The server refused the ${what} (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`})${said}`;
    };

    if (verb === "state") {
      url.pathname = checkpointId === undefined ? `${runPath}/state` : `${runPath}/checkpoints/${encodeURIComponent(checkpointId)}`;
      let answer: unknown;
      try { answer = await request(url, token, common); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
          if (error.status === 404) throw new RemoteError(checkpointId === undefined ? `No run ${runId} on the server.` : `No checkpoint ${checkpointId} in run ${runId}, or no such run.`);
          throw new RemoteError(refusedLine(error, "request"));
        }
        throw error;
      }
      const invalid = new RemoteError("Invalid state response.");
      if (!boundedJson(answer)) throw invalid;
      const lines: string[] = [];
      let values: unknown;
      if (checkpointId === undefined) {
        // runState: values is null before the first checkpoint; next and completed are lists.
        if (!(text(field(answer, "runId")) && Object.hasOwn(answer as object, "values") && names(field(answer, "next")))) throw invalid;
        values = field(answer, "values");
        lines.push(`status: ${text(field(answer, "status")) ? field(answer, "status") : "(unknown)"}`, `checkpoint: ${field(answer, "checkpointId") ?? "(none)"}`,
          ...(text(field(answer, "phase")) ? [`phase: ${field(answer, "phase")}`] : []),
          ...(typeof field(answer, "superstep") === "number" ? [`superstep: ${field(answer, "superstep")}`] : []),
          `next: ${(field(answer, "next") as string[]).join(", ") || "(none)"}`);
      } else {
        const cp = field(answer, "checkpoint");
        if (!(text(field(answer, "runId")) && validCheckpoint(cp))) throw invalid;
        values = field(cp, "state");
        lines.push(`checkpoint: ${field(cp, "id")}`, `phase: ${field(cp, "phase")}`, `superstep: ${field(cp, "superstep")}`,
          `createdAt: ${field(cp, "createdAt")}`, `next: ${(field(cp, "nextNodeIds") as string[]).join(", ") || "(none)"}`);
      }
      if (json) emit(jsonLine(answer, token, redact));
      else emit(`${lines.map((line) => human(line)).join("\n")}\nvalues:\n${block(JSON.stringify(values, null, 2))}\n`);
      return 0;
    }

    if (verb === "checkpoints") {
      const rows: unknown[] = [];
      let cursor = before, order: unknown = "newest_first", more: string | null = null, stopped = false;
      outputCap = LISTING_CAP;
      for (;;) {
        const params = new URLSearchParams();
        if (all && limitText === undefined) params.set("limit", String(PAGE_MAX)); else if (limitText !== undefined) params.set("limit", limitText);
        if (cursor !== undefined) params.set("before", cursor);
        url.pathname = `${runPath}/checkpoints`;
        url.search = params.toString();
        let page: unknown;
        try { page = await request(url, token, common); }
        catch (error) {
          if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
            if (error.status === 404) throw new RemoteError(`No run ${runId} on the server.`);
            throw new RemoteError(refusedLine(error, "request"));
          }
          throw error;
        }
        if (!boundedJson(page) || !validPage(page)) throw new RemoteError("Invalid checkpoints response.");
        if (!all) {
          if (json) { emit(jsonLine(page, token, redact)); return 0; }
          rows.push(...(field(page, "items") as unknown[])); more = field(page, "before") as string | null; break;
        }
        const items = field(page, "items") as unknown[], next = field(page, "before") as string | null;
        order = field(page, "order");
        rows.push(...items);
        more = next;
        if (next === null) break;
        if (items.length === 0 || next === cursor) throw new RemoteError("Invalid checkpoints response.");
        if (rows.length >= MAX_ROWS) { stopped = true; break; }
        cursor = next;
      }
      if (stopped) stderr(`note: ${human(`Stopped at ${MAX_ROWS} checkpoints; older ones exist. Continue with: omega runs checkpoints ${shellWord(runId)} --all --before ${shellWord(more!)} (same connection options).`)}\n`);
      if (json) { emit(jsonLine({ order, items: rows, before: more }, token, redact)); return 0; }
      let out = rows.length === 0 ? `(no checkpoints for run ${human(runId)})\n` : "CHECKPOINT  STEP  CREATED  NEXT  CHANGED\n";
      rows.forEach((row, index) => {
        const cp = field(row, "checkpoint"), state = field(cp, "state") as Record<string, unknown>;
        const olderRow = rows[index + 1], older = olderRow === undefined ? (more === null ? {} : undefined) : field(field(olderRow, "checkpoint"), "state") as Record<string, unknown>;
        const changed = cutForDisplay(changedKeys(state, older), 160, "…");
        out += `${human(`${field(cp, "id")}  ${field(cp, "superstep")}  ${field(cp, "createdAt")}  ${(field(cp, "nextNodeIds") as string[]).join(",") || "-"}  ${changed}`, 600)}\n`;
      });
      if (more !== null) out += stopped ? `Stopped at ${MAX_ROWS} checkpoints (see stderr).\n` : `${human(`more checkpoints: use --before ${more} (or --all).`)}\n`;
      emit(out);
      return 0;
    }

    // fork: one POST, never retried; its answer is final.
    url.pathname = `${runPath}/fork`;
    const acknowledged = options.has("--acknowledge-drift");
    const body = JSON.stringify({ checkpointId, ...(patch === undefined ? {} : { patch }), ...(acknowledged ? { acknowledgeDrift: true } : {}) });
    const check = `Check with: omega runs list (same connection options); the forked run is on run ${shellWord(runId)}'s thread.`;
    lostHint = `The server's answer was lost, so the fork may have been applied (Idempotency-Key ${key}). ${check}`;
    const again = repeatCommand(args, key!, givenKey !== undefined);
    repeat = `to apply it at most once, repeat it with the same key: ${again}`;
    // A 5xx releases the key (the route abandons its reservation on an error), so a repeat is a new request.
    repeatAfter5xx = `the server may have released the key with that error (it keeps it once the run has started), so check the run list first, then repeat only if the fork is missing: ${again}`;
    let answer: unknown;
    sent = true;
    try { answer = await request(url, token, { ...common, body, idempotencyKey: key!, acceptStatus: 201 }); }
    catch (error) {
      if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
        const code = error.code;
        if (error.status === 404) throw new RemoteError(`No run ${runId} on the server.`);
        if (code === "checkpoint_not_found") throw new RemoteError(`No checkpoint ${checkpointId} in run ${runId} (HTTP ${error.status}); nothing was started. See omega runs checkpoints ${shellWord(runId)}.`);
        if (error.status === 409 && code === "idempotency_in_flight") {
          repeat = `wait a moment, then repeat it with the same key to get the first request's answer: ${again}`;
          throw new KeyedRefusal(`A request with Idempotency-Key ${key} is still being handled (HTTP 409, idempotency_in_flight); its fork may still start.`);
        }
        // The entry's code changed since the run (fork-plan.ts): nothing started and the key was given back (routes.ts), so
        // the same fork confirmed with --acknowledge-drift may reuse it.
        if (error.status === 409 && code === "drift_not_acknowledged" && !acknowledged) {
          repeat = `to run the entry's current code, repeat it with --acknowledge-drift: ${repeatCommand(args, key!, givenKey !== undefined, ["--acknowledge-drift"])}`;
          throw new KeyedRefusal(`${refusedLine(error, "fork")}; nothing was started.`);
        }
        if (error.status === 422 && code === "idempotency_conflict") {
          throw new RemoteError(`Idempotency-Key ${key} was already used for a different request (HTTP 422, idempotency_conflict); nothing was started: `
            + "use a new --idempotency-key, or leave it out to send a fresh one.");
        }
        throw new RemoteError(`${refusedLine(error, "fork")}; nothing was started.`);
      }
      throw error;
    }
    const run = field(answer, "run");
    if (!boundedJson(answer) || !(text(field(run, "id")) && text(field(run, "status")))) throw new RemoteError("Invalid fork response.");
    applied = true;
    if (json) emit(jsonLine(answer, token, redact));
    else emit(`${human(`forked ${field(run, "id")}  ${field(run, "status")}  from ${runId} at ${checkpointId}`)}\n`);
    return 0;
  } catch (error) {
    const wide = (s: string) => human(s, REPEAT_MAX + 512);
    if (error instanceof UsageError) { stderr(`error: ${human(error.message)}\n`); return 2; }
    if (applied) {
      stderr(`error: ${human(`The fork was started (HTTP 2xx), but its output was withheld: ${error instanceof RemoteError ? error.message : "it could not be printed."}`)}\n`);
      return 1;
    }
    // A plain refusal: a 3xx or 4xx the server answered, or a check before anything was sent.
    if (error instanceof RemoteError && !(error instanceof RemoteStatusError && error.status >= 500) && !isLostRemote(error)) {
      stderr(`error: ${human(error.message)}\n`);
      if (error instanceof KeyedRefusal) stderr(`next: ${wide(repeat)}\n`);
      return 1;
    }
    // After the fork was sent, anything else (no answer, a timeout, a 5xx, an answer that cannot be trusted) leaves it unknown.
    if (changing && sent) {
      stderr(`error: ${human(lostHint)}\n`);
      stderr(`next: ${wide(error instanceof RemoteStatusError && error.status >= 500 ? repeatAfter5xx : repeat)}\n`);
      return 1;
    }
    stderr(`error: ${human(error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.")}\n`);
    return 1;
  }
}
/** An answer that arrived but cannot be trusted (oversize, invalid), which after a fork leaves its outcome unknown. */
function isLostRemote(error: unknown): boolean {
  return error instanceof RemoteError && !(error instanceof RemoteStatusError) && regExpTest(/^(Invalid fork response|Server response exceeds)/, error.message);
}
