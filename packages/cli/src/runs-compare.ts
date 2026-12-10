import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest, setOwn } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import { canonicalJson, compareRuns, readSide, renderText, summaryOf, UnreadableRun, type RunSide } from "./runs-diff.js";
import { shellWord } from "./runs-memory.js";
import {
  bearerSource, boundedJson, checkIdempotencyKey, jsonLine, RemoteError, RemoteStatusError, request, selectPair, serverUrl, UsageError, type ConnectionTier
} from "./runs-remote.js";

/**
 * `omega runs compare <runId> --model <id>…`: replay a finished, stateless, preset-free Studio run's entry and input on other
 * models and diff each result against the run, with the engine of `omega runs diff`. It starts runs, so it needs an explicit
 * connection (flags or the environment pair, never a profile). Reads: GET /studio/v1/runs/{id}, /trace-tree, /state and
 * /join. Writes: one POST /studio/v1/runs per model and repeat, with exactly `entry`, `input`, `model`, `preset: null` (the
 * entry as written, as the source ran) and `metadata`: `compareOf`, plus the run view's metadata without a run's control
 * decisions and the keys the server writes. The view publishes only `a2aTask` of a run's start metadata today, so in
 * practice only `compareOf` is sent; the run's other start metadata, `sessionId`, `userId` and `workspaceId` are not on the
 * view and are not carried.
 *
 * The run view does not carry the run's input. The first checkpoint's `state.input` is the workflow input the run started
 * with (core workflow.ts keeps it unchanged), so that is where the input is read. A run compare cannot reproduce on another
 * model is refused: a run on a thread (its history), a run started from a checkpoint of another run (a fork, an edit or a
 * replay from a checkpoint: its earlier steps are the parent's), a run with a preset (it can fix its own model) and a run
 * seeded from thread state.
 *
 * Exit codes (a CI gate): 0 every candidate equals the run (the same status and output; for a failed run also the same
 * error and stop reason), 1 any differs, 2 a usage error (before any request), a source run compare cannot replay (refused
 * after the one read of the run, before any start), or an entry that takes no model override (its first start is refused
 * and creates nothing), 3 a run could not be read, a start was refused or lost, a candidate's trace tree shows no call to
 * the requested model, or a candidate did not finish in time.
 */
export const RUNS_COMPARE_USAGE = [
  "omega runs compare <runId> --model <id> [--model <id>…] [--repeat <n>] [--max-steps <n>] [--json] [--show-io] [--timeout <s>] [--idempotency-key-prefix <k>] [--server <url> --token-file <path>]"
];

export interface RunsCompareIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly signal?: AbortSignal;
}

const CAP = 1048576;
const READ_CAP = 32 * CAP;
const MAX_MODELS = 5, MAX_REPEAT = 5, MAX_STEPS_MAX = 100000, MAX_STEPS_DEFAULT = 10000;
const TIMEOUT_DEFAULT = 300, TIMEOUT_MAX = 86400, REQUEST_TIMEOUT_MS = 30000;
const REPEAT_MAX = 8192;
const JOIN_SLICE_MS = 240000;
const FINISHED = ["succeeded", "failed", "refused", "cancelled"];

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function sha12(value: string): string { return createHash("sha256").update(value).digest().subarray(0, 6).toString("hex"); }

interface CompareOptions {
  readonly runId: string;
  readonly models: readonly string[];
  readonly repeat: number;
  readonly maxSteps: number;
  readonly timeout: number;
  readonly json: boolean;
  readonly showIo: boolean;
  readonly prefix: string | undefined;
  readonly server: string | undefined;
  readonly tokenFile: string | undefined;
}

function boundedInteger(value: string | undefined, flag: string, max: number, fallback: number): number {
  requireValue(value === undefined || (regExpTest(/^\d{1,7}(?![\s\S])/, value) && Number(value) >= 1 && Number(value) <= max),
    `${flag} must be a base-10 integer from 1 to ${max}.`);
  return value === undefined ? fallback : Number(value);
}

function parseOptions(args: readonly string[]): CompareOptions {
  const values = new Map<string, string>(), models: string[] = [], positional: string[] = [];
  const known = ["--model", "--repeat", "--max-steps", "--json", "--show-io", "--timeout", "--idempotency-key-prefix", "--server", "--token-file"];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    requireValue(known.includes(arg) && (arg === "--model" || !values.has(arg)), `Unknown or repeated option for omega runs compare: ${printable(arg)}.`);
    if (arg === "--json" || arg === "--show-io") { values.set(arg, "true"); continue; }
    const value = args[++i];
    requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
    if (arg === "--model") {
      requireValue(regExpTest(/^\S{1,200}(?![\s\S])/u, value) && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, value), "--model must be one model id of 1 to 200 characters without whitespace.");
      requireValue(!models.includes(value), `--model ${printable(value)} is repeated.`);
      models.push(value);
    } else values.set(arg, value);
  }
  requireValue(positional.length === 1, "omega runs compare needs exactly one run id: omega runs compare <runId> --model <id>.");
  const runId = positional[0]!;
  requireValue(runId.length <= 4096 && runId !== "." && runId !== ".." && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, runId), "Invalid run id.");
  requireValue(models.length >= 1 && models.length <= MAX_MODELS, `omega runs compare needs from 1 to ${MAX_MODELS} --model options.`);
  const prefix = values.get("--idempotency-key-prefix");
  requireValue(prefix === undefined || regExpTest(/^[\x21-\x7e]{1,128}(?![\s\S])/, prefix), "--idempotency-key-prefix must be 1 to 128 visible ASCII characters.");
  return {
    runId, models, repeat: boundedInteger(values.get("--repeat"), "--repeat", MAX_REPEAT, 1),
    maxSteps: boundedInteger(values.get("--max-steps"), "--max-steps", MAX_STEPS_MAX, MAX_STEPS_DEFAULT),
    timeout: boundedInteger(values.get("--timeout"), "--timeout", TIMEOUT_MAX, TIMEOUT_DEFAULT),
    json: values.has("--json"), showIo: values.has("--show-io"), prefix, server: values.get("--server"), tokenFile: values.get("--token-file")
  };
}

/** The key one start sends: the prefix, then a digest of the run and model, then the repeat number. */
function startKey(prefix: string, runId: string, model: string, repeat: number): string {
  const key = `${prefix}.${sha12(`${runId}\0${model}`)}.${repeat}`;
  checkIdempotencyKey(key);
  return key;
}

/** The first checkpoint's `state.input`, where Studio keeps the input a run started with. */
function sourceInput(run: unknown, id: string): { readonly value: unknown } {
  const checkpoints = field(run, "checkpoints");
  let best: { readonly superstep: number; readonly state: Record<string, unknown> } | undefined;
  if (Array.isArray(checkpoints)) for (const checkpoint of checkpoints) {
    const state = field(checkpoint, "state"), superstep = field(checkpoint, "superstep");
    if (!object(state) || !Object.hasOwn(state, "input") || typeof superstep !== "number") continue;
    if (best === undefined || superstep < best.superstep) best = { superstep, state };
  }
  if (best === undefined) throw new UnreadableRun(`The input of run ${id} is not on its first checkpoint, so it cannot be replayed.`);
  return { value: ownField(best.state, "input") };
}

function modelOf(run: unknown): string {
  const model = field(run, "model"), effective = field(model, "effective"), requested = field(model, "requested");
  return text(effective) ? effective : text(requested) ? requested : "unknown";
}

/**
 * Why compare cannot replay this run on another model, or undefined when it can. The run view's `threadId` (a thread turn
 * keeps the thread's history), `lineage.parentCheckpointId` (a fork, edit or replay from a checkpoint: its earlier steps are
 * the parent's), `preset` (a preset can fix its own model, which would defeat the comparison) and `metadata.threadState`
 * (a run seeded from its thread's state, which only thread runs are).
 */
function unreplayable(run: unknown, id: string): string | undefined {
  const threadId = field(run, "threadId");
  if (threadId !== null && threadId !== undefined) return `Run ${id} ran on a thread; compare replays only stateless runs.`;
  const lineage = field(run, "lineage"), checkpoint = field(lineage, "parentCheckpointId");
  if (checkpoint !== null && checkpoint !== undefined) {
    return `Run ${id} started from a checkpoint of run ${String(field(lineage, "parentRunId"))}; compare replays only runs started from their entry's input.`;
  }
  const preset = field(run, "preset");
  if (preset !== null && preset !== undefined) return `Run ${id} ran with a preset, which can fix its own model; compare replays only preset-free runs.`;
  // Defensive: today the server publishes only `a2aTask` of a run's start metadata on its view (studio run-execution.ts:373),
  // and the threadId refusal above already covers every run seeded from thread state.
  if (field(field(run, "metadata"), "threadState") !== undefined) return `Run ${id} started from its thread's state; compare replays only stateless runs.`;
  return undefined;
}

/**
 * Run metadata keys a start does not take back: a run's control decisions (Studio runs/retry.ts RUN_CONTROL_KEYS), the keys the
 * server writes and refuses on a start (`studioPreset`, `studioExperiment`: presets/resolve.ts), the thread-state seed, and
 * `a2aTask`, which names the A2A task the run was.
 */
const NOT_CARRIED = ["workflowApprovals", "workflowResumes", "studioLangGraphAnswers", "workflowRunClaim", "studioModel",
  "studioPreset", "studioExperiment", "threadState", "a2aTask", "compareOf", "__proto__"];

/** The run view's metadata a candidate carries, without the keys in NOT_CARRIED. */
function carriedMetadata(run: unknown): Record<string, unknown> {
  const metadata = field(run, "metadata"), carried: Record<string, unknown> = {};
  if (object(metadata)) for (const key of Object.keys(metadata)) if (!NOT_CARRIED.includes(key)) setOwn(carried, key, ownField(metadata, key));
  return carried;
}

/**
 * How a failed run failed, as one canonical string: the run view's `error` (its code and message), each failed step's node and
 * error (core AgentWorkflowStepResult.error), and `stopReason`.
 */
function failureOf(run: unknown): string {
  const error = field(run, "error"), steps = field(run, "steps");
  return canonicalJson({
    error: object(error) ? { code: field(error, "code") ?? null, message: field(error, "message") ?? null } : null,
    steps: Array.isArray(steps) ? steps.filter((step) => field(step, "status") === "failed")
      .map((step) => ({ nodeId: field(step, "nodeId") ?? null, error: field(step, "error") ?? null })) : [],
    stopReason: field(run, "stopReason") ?? null
  });
}

/** Studio's refusal of `model` on an entry without one changeable agent (threads/run-model.ts withStudioRunModel). */
function refusesModel(error: unknown): boolean {
  return error instanceof RemoteStatusError && error.status === 400 && error.code === "invalid_run" && error.serverMessage !== undefined
    && regExpTest(/^model needs a single changeable agent/, error.serverMessage);
}

interface Candidate {
  readonly model: string;
  readonly runId: string;
  readonly repeat: number;
  readonly side: RunSide;
  readonly result: ReturnType<typeof compareRuns>;
  /** The candidate counts as equal: the same status and output, and for a failed source the same failure. */
  readonly outputEqual: boolean;
  /** For a failed source: the candidate failed with the same error and stop reason. */
  readonly failureEqual: boolean;
}
interface Row {
  readonly model: string; readonly runs: number; readonly equalOutputs: number; readonly equalRate: number;
  readonly meanDurationMs: number | null; readonly meanTokens: number; readonly meanCostUsd: number | null;
}
function mean(values: readonly (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) / known.length;
}
function tableOf(candidates: readonly Candidate[], models: readonly string[]): Row[] {
  return models.map((model) => {
    const own = candidates.filter((candidate) => candidate.model === model);
    const equal = own.filter((candidate) => candidate.outputEqual).length;
    return { model, runs: own.length, equalOutputs: equal, equalRate: own.length === 0 ? 0 : equal / own.length,
      meanDurationMs: mean(own.map((candidate) => candidate.side.durationMs)), meanTokens: mean(own.map((candidate) => candidate.side.tokens)) ?? 0,
      meanCostUsd: mean(own.map((candidate) => candidate.side.costUsd)) };
  });
}

/** A start whose answer may have been lost: the request went out and no trustworthy answer came back. */
class LostStart extends RemoteError {}

export async function runsCompareCommand(args: readonly string[], io: RunsCompareIo): Promise<number> {
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => maskForDisplay(bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s);
  const human = (s: string, width = 320) => cutForDisplay(printable(redact(s)), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Run output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Run output exceeds 1 MiB; nothing was written.");
    io.stdout(out);
  };
  let repeatLine = "";
  try {
    const options = parseOptions(args);
    const prefix = options.prefix ?? randomUUID();
    // Every key is checked before the first request.
    for (const model of options.models) for (let n = 1; n <= options.repeat; n++) startKey(prefix, options.runId, model, n);
    // Starting runs is a write: only an explicit flag pair or the environment pair, never the active profile.
    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    const flagged = options.server !== undefined || options.tokenFile !== undefined;
    const flagTier: ConnectionTier = { source: "flags", server: options.server, file: options.tokenFile };
    const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
    const { raw, tokenFile, source } = selectPair(flagged ? [flagTier] : [envTier], true);
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes: [] }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    const path = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1(?![\s\S])/, "");
    const target = (tail: string): URL => { const next = new URL(url.href); next.search = ""; next.pathname = `${path}/studio/v1${tail}`; return next; };
    const signal = io.signal === undefined ? {} : { signal: io.signal };
    // The command that sends the same starts again: the same prefix gives the same keys, so no run is started twice.
    const again = `omega runs compare ${args.map(shellWord).join(" ")}${options.prefix === undefined ? ` --idempotency-key-prefix ${shellWord(prefix)}` : ""}`;
    repeatLine = again.length <= REPEAT_MAX && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, again) ? again
      : `the same command${options.prefix === undefined ? ` with --idempotency-key-prefix ${shellWord(prefix)} added` : ""}`;

    if (options.prefix === undefined) io.stderr(`idempotency-key-prefix: ${prefix}\n`);
    const get = async (id: string, tail: string, noun: string, optional = false, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> => {
      try { return await request(target(`/runs/${encodeURIComponent(id)}${tail}`), token, { noun, timeoutMs, maxBytes: READ_CAP, ...signal }); }
      catch (error) {
        if (optional) return undefined;
        if (error instanceof RemoteStatusError && error.status === 404) throw new UnreadableRun(`No run ${id} on the server.`);
        throw new UnreadableRun(error instanceof RemoteError ? error.message : `Run ${id} could not be read: the request failed, timed out, or returned invalid JSON.`);
      }
    };
    const load = async (id: string, run: unknown): Promise<RunSide> => {
      const tree = await get(id, "/trace-tree", "Run trace tree");
      const state = await get(id, "/state", "Run state", true);
      return readSide(id, run, tree, state);
    };

    const sourceRun = await get(options.runId, "", "Run");
    if (!(boundedJson(sourceRun) && object(sourceRun) && field(sourceRun, "id") === options.runId && text(field(sourceRun, "status")))) {
      throw new UnreadableRun(`Run ${options.runId} has an invalid response.`);
    }
    const status = String(field(sourceRun, "status"));
    requireValue(status === "succeeded" || status === "failed" || status === "refused", status === "cancelled"
      ? `omega runs compare needs a finished run: ${options.runId} was cancelled.`
      : `omega runs compare needs a finished run: ${options.runId} is ${status === "running" ? "still running" : `not finished (still ${status})`}.`);
    // Refused after this one read, before any other request: context a stateless start would silently drop.
    const refusal = unreplayable(sourceRun, options.runId);
    if (refusal !== undefined) throw new UsageError(refusal);
    const entry = field(sourceRun, "entryId");
    if (!text(entry)) throw new UnreadableRun(`Run ${options.runId} was not started from an entry, so it cannot be replayed.`);
    const input = sourceInput(sourceRun, options.runId).value;
    const metadata = { ...carriedMetadata(sourceRun), compareOf: options.runId };
    const sourceModel = modelOf(sourceRun);
    const sourceFailed = status === "failed" || status === "refused", sourceFailure = failureOf(sourceRun);
    const sourceSide = await load(options.runId, sourceRun);

    const candidates: Candidate[] = [];
    for (const model of options.models) for (let repeat = 1; repeat <= options.repeat; repeat++) {
      // `preset: null` runs the entry as written, as the source ran (it had no preset), not the entry's default preset now.
      const body = JSON.stringify({ entry, input, model, preset: null, metadata });
      let created: unknown;
      try {
        created = await request(target("/runs"), token, { body, idempotencyKey: startKey(prefix, options.runId, model, repeat), noun: "Run", errorCode: true, timeoutMs: REQUEST_TIMEOUT_MS, ...signal });
      } catch (error) {
        if (refusesModel(error)) throw new UsageError("This entry does not take a model override; compare cannot replay it on another model.");
        if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500 && !(error.status === 409 && error.code === "idempotency_in_flight")) {
          throw new RemoteError(`The server refused to start run ${options.runId} on model ${model} (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}); that start created nothing.`);
        }
        throw new LostStart(`The answer to the start on model ${model} was lost or not trusted, so it may have been applied (Idempotency-Key prefix ${prefix}).`);
      }
      const id = field(created, "id");
      if (!(boundedJson(created) && object(created) && text(id) && id.length <= 4096)) {
        throw new LostStart(`The answer to the start on model ${model} was invalid, so it may have been applied (Idempotency-Key prefix ${prefix}).`);
      }
      // A join answers when the run stops, so it is asked for in slices shorter than the HTTP client's own header timeout
      // (300 s); joining again is harmless. --timeout bounds the whole wait.
      const joinUntil = Date.now() + options.timeout * 1000;
      let joined: unknown;
      for (;;) {
        const slice = Math.min(joinUntil - Date.now(), JOIN_SLICE_MS);
        if (slice <= 0) throw new UnreadableRun(`Run ${id} (model ${model}) did not finish within ${options.timeout} s; it goes on on the server.`);
        try { joined = await request(target(`/runs/${encodeURIComponent(id)}/join`), token, { noun: "Run join", timeoutMs: slice, maxBytes: READ_CAP, ...signal }); break; }
        catch (error) {
          if (io.signal?.aborted === true) throw error;
          // With the caller's signal not aborted, the only abort left is this slice's own timeout (fetch rejects with the
          // signal's DOMException reason). Told apart by class: an inherited `name` is never read.
          if (error instanceof DOMException) continue;
          if (error instanceof RemoteStatusError && error.status === 404) throw new UnreadableRun(`No run ${id} on the server.`);
          if (error instanceof RemoteStatusError && error.status === 409) throw new UnreadableRun(`Run ${id} (model ${model}) was refused a join (HTTP 409).`);
          throw new UnreadableRun(error instanceof RemoteError ? error.message : `Run ${id} (model ${model}) could not be read: the request failed or returned invalid JSON.`);
        }
      }
      if (!(object(joined) && field(joined, "id") === id && FINISHED.includes(String(field(joined, "status"))))) {
        throw new UnreadableRun(`Run ${id} (model ${model}) did not finish: its status is ${printable(String(field(joined, "status")))}.`);
      }
      const side = await load(id, joined);
      // The run view's `model.effective` only echoes the request (studio threads/run-model.ts:22). The trace tree's model
      // calls show what ran: an inline agent that keeps its own model never calls the requested one.
      if (!side.models.includes(model)) {
        throw new RemoteError(`Run ${id} did not call the requested model ${model}; its trace shows ${side.models.length === 0 ? "no model call" : `calls to ${side.models.join(", ")}`}.`);
      }
      const result = compareRuns(sourceSide, side, options.maxSteps);
      const failureEqual = !sourceFailed || failureOf(joined) === sourceFailure;
      candidates.push({ model, runId: id, repeat, side, result, outputEqual: result.outputEqual && !result.statusDiffers && failureEqual, failureEqual });
    }
    const table = tableOf(candidates, options.models);
    const allEqual = candidates.every((candidate) => candidate.outputEqual);
    if (options.json) {
      emit(jsonLine({
        source: { runId: options.runId, model: sourceModel },
        candidates: candidates.map((candidate) => ({ model: candidate.model, runId: candidate.runId, repeat: candidate.repeat, summary: summaryOf(candidate.side),
          delta: field(candidate.result.report, "delta"), firstDivergence: field(candidate.result.report, "firstDivergence") ?? null, outputEqual: candidate.outputEqual })),
        table
      }, token, redact));
      return allEqual ? 0 : 1;
    }
    const out: string[] = [human(`Source run ${options.runId}  model ${sourceModel}  entry ${entry}`)];
    for (const candidate of candidates) {
      out.push("", human(`== ${candidate.model}${options.repeat > 1 ? ` #${candidate.repeat}` : ""}  run ${candidate.runId}`));
      out.push(renderText(candidate.result, options, human).trimEnd());
      if (sourceFailed) out.push(`Failure equals the source's: ${candidate.failureEqual ? "yes" : "no"}`);
      out.push(`Output equals the source's: ${candidate.outputEqual ? "yes" : "no"}`);
    }
    out.push("", "Models");
    for (const row of table) {
      out.push(human(`  ${row.model}  runs ${row.runs}  equal ${row.equalOutputs}/${row.runs}${options.repeat > 1 ? `  stable ${Math.round(row.equalRate * 100)}%` : ""}`
        + `  duration ${row.meanDurationMs === null ? "-" : `${(row.meanDurationMs / 1000).toFixed(2)}s`}  tokens ${Number(row.meanTokens.toFixed(1))}`
        + `  cost ${row.meanCostUsd === null ? "unpriced" : `$${Number(row.meanCostUsd.toPrecision(6))}`}`));
    }
    out.push(`Result: ${allEqual ? "every candidate's output equals the source's" : "a candidate's output differs from the source's"}`);
    emit(`${out.join("\n")}\n`);
    return allEqual ? 0 : 1;
  } catch (error) {
    if (io.signal?.aborted === true) return 130;
    const usage = error instanceof UsageError;
    const message = usage || error instanceof RemoteError || error instanceof UnreadableRun ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    io.stderr(`error: ${human(usage && !message.includes("omega runs compare") ? `omega runs compare: ${message}` : message)}\n`);
    if (error instanceof LostStart) io.stderr(`next: ${human(repeatLine, REPEAT_MAX + 512)}\n`);
    return usage ? 2 : 3;
  }
}
