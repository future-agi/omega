import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import { checkId, shellWord } from "./runs-memory.js";
import {
  activeProfileConnection, bearerSource, boundedJson, checkIdempotencyKey, jsonLine, RemoteError, RemoteStatusError, request,
  selectPair, serverUrl, UsageError, type ConnectionTier
} from "./runs-remote.js";
import { projectAuthFlag } from "./runs-project-auth.js";

/**
 * `omega runs evaluate | evaluations | to-dataset`: a Studio run scored after the fact, continuous/backfill
 * evaluation of completed runs, a run's evaluations, and a run's step kept as a dataset row. The wire shapes are the handlers' own:
 *  - POST /studio/v1/runs/{runId}/evaluations (packages/studio/src/runs/evaluations.ts) takes `{ evaluators: [{ ref }] }`,
 *    a registry evaluator `name` or `name@version` (1 to 20), and answers 201 with one StudioRunEvaluation: `score`, `passed`
 *    and one entry of `judges` per evaluator (`id`, `kind`, `score`, `passed`, `reason`). GET answers `{ protocol, evaluations }`.
 *  - GET /studio/v1/runs (packages/studio/src/routes/runs.ts) takes `status`, `limit` (1..1000), and `offset`, and answers
 *    `{ runs, total, nextOffset }` newest first; `--watch` and `--backfill` poll completed runs through it.
 *  - GET /studio/v1/runs/{runId}/test-row (datasets/routes.ts previewRow) needs `nodeId` and takes `superstep`; it answers
 *    `{ protocol, input, output, source }`. The row is then added by POST /studio/v1/datasets/{name}/rows with the step form
 *    `{ step: { runId, nodeId, superstep } }` (studio-protocol dataset.ts), pinned to the superstep the preview resolved, the
 *    body `omega datasets rows add-run` sends: the server builds the row from that step itself (datasets/from-step.ts) and
 *    keeps it as the row's source, which the hand-written `{ input, output }` form stores as null. It answers 201 with
 *    `{ protocol, dataset, row, rows }`, the row's source naming the step; a missing dataset is made, so a 404 is the run.
 * Both writes are keyed by Studio's write-receipt layer, so each sends one Idempotency-Key (--idempotency-key or a fresh
 * one) and a lost answer prints it with the exact command to repeat: the repeat applies the change at most once.
 */
export const RUNS_EVALUATE_USAGE = [
  "omega runs evaluate <runId> --evaluator <name[@version]> [--evaluator <name[@version]> …] [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs evaluate [--watch] [--backfill <n>] [--sample <rate>] [--seed <int>] [--interval-ms <ms>] [--max-runs <n>] --evaluator <name[@version]> [--evaluator <name[@version]> …] [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs evaluations <runId> [--timeout <s>] [--json] [--server <url> --token-file <path>]",
  "omega runs to-dataset <runId> --dataset <name> --node <nodeId> [--superstep <n>] [--dry-run] [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]"
];
export const RUNS_EVALUATE_VERBS = ["evaluate", "evaluations", "to-dataset"];
export interface RunsEvaluateIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Ends watch or backfill early, as Ctrl-C does; defaults to the process's SIGINT while watching. */
  readonly signal?: AbortSignal;
  /** Injectable sleep for deterministic watch tests; defaults to abortable setTimeout. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const CAP = 1048576;
const EVALUATIONS = "studio-run-evaluations/1", DATASETS = "studio-datasets/1";
const MAX_EVALUATORS = 20, SHOWN_ROWS = 200, TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600, MAX_JUDGES = 20, MAX_EVALUATIONS = 10_000;
const WATCH_PAGE = 1000, WATCH_MAX_SCAN = 10_000, WATCH_SEEN_CAP = 50_000;
const BACKFILL_MIN = 1, BACKFILL_MAX = 1000;
const INTERVAL_MS_DEFAULT = 2000, INTERVAL_MS_MIN = 50, INTERVAL_MS_MAX = 60_000;
const MAX_RUNS_MIN = 1, MAX_RUNS_MAX = 10_000;
const TERMINAL_STATUSES = ["succeeded", "failed", "refused", "cancelled"];
const READ_STATUSES = ["queued", "running", "paused", "waiting", "interrupted", ...TERMINAL_STATUSES];
/** A registry evaluator name (packages/studio-protocol evaluator-registry.ts), optionally with a positive version. */
const EVALUATOR = /^[a-z][a-z0-9-]{0,39}(?:@[1-9][0-9]{0,14})?(?![\s\S])/;
/** The dataset name Studio accepts (the one `omega datasets` checks). */
const DATASET = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const TEXT = /^[^\p{C}\p{Zl}\p{Zp}]{1,200}(?![\s\S])/u;
const SUPERSTEP = /^(?:0|[1-9][0-9]{0,15})(?![\s\S])/;
const SAMPLE_RATE = /^(?:\d+(?:\.\d+)?|\.\d+)(?![\s\S])/;
const WHOLE_INT = /^(?:0|[1-9][0-9]{0,15})(?![\s\S])/;
const REPEAT_MAX = 8192;

interface WatchRunRow {
  readonly id: string;
  readonly status: string;
  readonly entry: string | undefined;
}

/**
 * Deterministic run sampling decision for `--sample <rate>`: hashes `seed:runId` with SHA-256 and maps
 * the leading 32 bits onto `[0, 1)`. Rate 0 skips all runs; rate 1 keeps all runs; intermediate rates
 * produce a reproducible decision for every `(runId, seed)` pair.
 */
export function shouldSampleRun(runId: string, rate: number, seed = 0): boolean {
  if (!Number.isFinite(rate) || rate <= 0) return false;
  if (rate >= 1) return true;
  const digest = createHash("sha256").update(`${seed}:${runId}`).digest();
  const bucket = digest.readUInt32BE(0);
  return bucket / 0x1_0000_0000 < rate;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function parseSampleRate(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const value = Number(raw);
  requireValue(regExpTest(SAMPLE_RATE, raw) && Number.isFinite(value) && value >= 0 && value <= 1,
    "--sample must be a number from 0 to 1 (for example 0.25 or 1).");
  return value;
}

function parseBoundedWhole(raw: string | undefined, flag: string, min: number, max: number, fallback: number | undefined): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  requireValue(regExpTest(WHOLE_INT, raw) && Number.isSafeInteger(value) && value >= min && value <= max,
    `${flag} must be a base-10 integer from ${min} to ${max}.`);
  return value;
}

function validWatchRunRow(value: unknown): WatchRunRow | undefined {
  const id = field(value, "id"), status = field(value, "status");
  if (typeof id !== "string" || id.length === 0 || id.length > 4096 || id === "." || id === ".." || id.includes("/") || regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, id)) {
    return undefined;
  }
  try { encodeURIComponent(id); } catch { return undefined; }
  if (typeof status !== "string" || !READ_STATUSES.includes(status)) return undefined;
  const entryId = field(value, "entryId"), workflowId = field(value, "workflowId");
  const entry = typeof entryId === "string" && entryId.length > 0 ? entryId : typeof workflowId === "string" && workflowId.length > 0 ? workflowId : undefined;
  return { id, status, entry };
}

function retryableWatchError(error: unknown): boolean {
  if (error instanceof RemoteStatusError) return error.status >= 500 || error.status === 429;
  if (error instanceof UsageError || error instanceof RemoteError) return false;
  return error instanceof TypeError || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function score(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
/** A refusal whose next step repeats the same change with the same Idempotency-Key (the first request is still running). */
class KeyedRefusal extends RemoteError {}

function validJudge(value: unknown): boolean {
  return text(field(value, "id")) && text(field(value, "kind")) && score(field(value, "score")) && typeof field(value, "passed") === "boolean"
    && typeof field(value, "reason") === "string";
}
/** One StudioRunEvaluation (studio-protocol run-evaluation.ts) of the run asked for. */
function validEvaluation(value: unknown, runId: string): boolean {
  const judges = field(value, "judges");
  return field(value, "protocol") === EVALUATIONS && text(field(value, "id")) && field(value, "runId") === runId && score(field(value, "score"))
    && typeof field(value, "passed") === "boolean" && text(field(value, "createdAt")) && Number.isFinite(Date.parse(field(value, "createdAt") as string))
    && Array.isArray(judges) && judges.length <= MAX_JUDGES && judges.every(validJudge);
}
/** A row source (studio-protocol dataset.ts) naming this step: the run, the node, the superstep asked for, an entry id or null. */
function sameStep(from: unknown, runId: string, nodeId: string, superstep: number | undefined): boolean {
  const entryId = field(from, "entryId");
  return object(from) && field(from, "runId") === runId && field(from, "nodeId") === nodeId && count(field(from, "superstep"))
    && (superstep === undefined || field(from, "superstep") === superstep) && (entryId === undefined || entryId === null || text(entryId));
}
function validPreview(answer: unknown, runId: string, nodeId: string, superstep: number | undefined): boolean {
  return field(answer, "protocol") === DATASETS && object(answer) && Object.hasOwn(answer, "input") && Object.hasOwn(answer, "output")
    && sameStep(field(answer, "source"), runId, nodeId, superstep);
}
/** StudioDatasetRowAdded for the dataset asked for, its row kept from the step sent. */
function validAdded(answer: unknown, dataset: string, runId: string, nodeId: string, superstep: number): boolean {
  const row = field(answer, "row"), rows = field(answer, "rows");
  return field(answer, "protocol") === DATASETS && field(answer, "dataset") === dataset && text(field(row, "id")) && Object.hasOwn(row as object, "input")
    && sameStep(field(row, "source"), runId, nodeId, superstep) && count(rows) && rows >= 1 && rows <= 10000;
}

/** `evaluate`, `evaluations` or `to-dataset` (the arguments from the verb on); 0 ok, 1 refused or failed, 2 usage error, 130 Ctrl-C while watching. */
export async function runsEvaluateCommand(args: readonly string[], io: RunsEvaluateIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((chunk: string) => void process.stdout.write(chunk));
  const stderr = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((chunk: string) => void process.stderr.write(chunk));
  const sleepFn = (Object.hasOwn(io, "sleep") ? io.sleep : undefined) ?? defaultSleep;
  let signal = Object.hasOwn(io, "signal") ? io.signal : undefined;
  let controller: AbortController | undefined, stopSigint: (() => void) | undefined;
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Output exceeds 1 MiB; nothing was printed.");
    stdout(out);
  };
  // `sent`: a change's request went out, so a lost answer leaves it unknown. `applied`: the server answered a change with
  // a 2xx this command checked, so a later refusal to print is about the output only.
  let changing = false, sent = false, applied = false, lostHint = "", repeat = "", repeatAfter5xx = "", keyed = true, batchMode = false;
  try {
    const verb = args[0];
    requireValue(verb !== undefined && RUNS_EVALUATE_VERBS.includes(verb), `omega runs needs one of: ${RUNS_EVALUATE_VERBS.join(", ")}.`);
    const dry = verb === "to-dataset" && args.includes("--dry-run");
    changing = verb === "evaluate" || (verb === "to-dataset" && !dry);
    const allowed = ["--server", "--token-file", "--timeout", "--json",
      ...(verb === "evaluate" ? ["--evaluator", "--idempotency-key", "--watch", "--backfill", "--sample", "--seed", "--interval-ms", "--max-runs"] : []),
      ...(verb === "to-dataset" ? ["--dataset", "--node", "--superstep", "--dry-run", "--idempotency-key"] : [])];
    const options = new Map<string, string>(), positional: string[] = [], evaluators: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && (arg === "--evaluator" || !options.has(arg)), `Unknown or repeated option ${arg} for omega runs ${verb}.`);
      const value = arg === "--json" || arg === "--dry-run" || arg === "--watch" ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      if (arg === "--evaluator") evaluators.push(value); else options.set(arg, value);
    }
    const watchMode = verb === "evaluate" && options.has("--watch");
    const backfillCount = verb === "evaluate"
      ? parseBoundedWhole(options.get("--backfill"), "--backfill", BACKFILL_MIN, BACKFILL_MAX, undefined)
      : undefined;
    batchMode = watchMode || backfillCount !== undefined;
    let sampleRate = 1, seed = 0, intervalMs = INTERVAL_MS_DEFAULT, maxRuns: number | undefined;
    let runId = "";
    if (verb === "evaluate") {
      if (batchMode) {
        requireValue(positional.length === 0, "Do not pass <runId> with --watch or --backfill.");
        requireValue(!options.has("--idempotency-key"), "--idempotency-key applies to a single <runId>, not --watch or --backfill.");
        sampleRate = parseSampleRate(options.get("--sample"));
        seed = parseBoundedWhole(options.get("--seed"), "--seed", 0, Number.MAX_SAFE_INTEGER, 0)!;
        intervalMs = parseBoundedWhole(options.get("--interval-ms"), "--interval-ms", INTERVAL_MS_MIN, INTERVAL_MS_MAX, INTERVAL_MS_DEFAULT)!;
        maxRuns = parseBoundedWhole(options.get("--max-runs"), "--max-runs", MAX_RUNS_MIN, MAX_RUNS_MAX, undefined);
      } else {
        requireValue(!options.has("--sample") && !options.has("--seed") && !options.has("--interval-ms") && !options.has("--max-runs"),
          "--sample, --seed, --interval-ms and --max-runs require --watch or --backfill.");
        requireValue(positional.length === 1, "omega runs evaluate needs <runId>, or --watch / --backfill <n>.");
        runId = checkId(positional[0], "run");
      }
      requireValue(evaluators.length > 0, "omega runs evaluate needs at least one --evaluator <name[@version]>.");
      requireValue(evaluators.length <= MAX_EVALUATORS, `--evaluator may be given at most ${MAX_EVALUATORS} times.`);
      for (const name of evaluators) requireValue(regExpTest(EVALUATOR, name),
        "--evaluator must be a registry evaluator name (lowercase letters, digits and hyphens, starting with a letter), optionally @<version>.");
      requireValue(new Set(evaluators).size === evaluators.length, "--evaluator names must not repeat.");
    } else {
      requireValue(positional.length === 1, `omega runs ${verb} needs <runId>.`);
      runId = checkId(positional[0], "run");
    }
    let dataset = "", node = "", superstep: number | undefined;
    if (verb === "to-dataset") {
      requireValue(options.has("--dataset"), "omega runs to-dataset needs --dataset <name>.");
      dataset = options.get("--dataset")!;
      requireValue(regExpTest(DATASET, dataset), "Invalid --dataset: use 1-64 letters, digits, _ or -, starting with a letter or digit.");
      requireValue(options.has("--node"), "omega runs to-dataset needs --node <nodeId>: the run step to keep, as the run's steps show it.");
      node = options.get("--node")!;
      requireValue(regExpTest(TEXT, node), "Invalid --node: use 1-200 characters without control characters.");
      const stepText = options.get("--superstep");
      requireValue(stepText === undefined || (regExpTest(SUPERSTEP, stepText) && Number.isSafeInteger(Number(stepText))), "--superstep must be a whole number of at least 0.");
      superstep = stepText === undefined ? undefined : Number(stepText);
    }
    const timeoutText = options.get("--timeout");
    requireValue(timeoutText === undefined || (regExpTest(/^\d{1,4}(?![\s\S])/, timeoutText) && Number(timeoutText) >= 1 && Number(timeoutText) <= TIMEOUT_MAX),
      `--timeout must be a base-10 integer from 1 to ${TIMEOUT_MAX}.`);
    const timeoutMs = (timeoutText === undefined ? TIMEOUT_DEFAULT : Number(timeoutText)) * 1000;
    const givenKey = options.get("--idempotency-key");
    checkIdempotencyKey(givenKey);
    const key = changing && !batchMode ? givenKey ?? randomUUID() : undefined;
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
    const { raw, tokenFile, source } = selectPair(tiers, changing, verb === "evaluate" ? "a run's evaluations" : "a dataset");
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
    const at = (path: string, search = ""): URL => { const next = new URL(url); next.pathname = `${base}/studio/v1${path}`; next.search = search; return next; };
    const json = options.has("--json");
    const common = { errorCode: true, timeoutMs } as const;
    // Anything the server answers is checked as the handler's shape first.
    const bounded = (answer: unknown, what: string): void => { if (!boundedJson(answer)) throw new RemoteError(`Invalid ${what} response.`); };

    if (verb === "evaluate" && batchMode) {
      if (signal === undefined) {
        controller = new AbortController();
        signal = controller.signal;
        stopSigint = () => { controller!.abort(); };
        process.on("SIGINT", stopSigint);
      }
      const activeSignal: AbortSignal = signal;
      const isAborted = (): boolean => activeSignal.aborted;
      const evalBody = JSON.stringify({ evaluators: evaluators.map((ref) => ({ ref })) });
      const seen = new Set<string>();
      const remember = (id: string): void => {
        seen.add(id);
        if (seen.size > WATCH_SEEN_CAP) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      };
      let evaluated = 0, passed = 0, failed = 0, skippedSample = 0, skippedAlreadyEvaluated = 0, errors = 0;
      const reachedLimit = (): boolean => maxRuns !== undefined && evaluated >= maxRuns;

      const listTerminalRuns = async (): Promise<WatchRunRow[]> => {
        const rows: WatchRunRow[] = [];
        for (let offset = 0; rows.length < WATCH_MAX_SCAN; ) {
          const params = new URLSearchParams({
            status: TERMINAL_STATUSES.join(","),
            limit: String(WATCH_PAGE),
            offset: String(offset)
          });
          let answer: unknown;
          try {
            answer = await request(at("/runs", params.toString()), token, {
              ...common, noun: "Runs", signal: activeSignal
            });
          } catch (error) {
            if (isAborted()) throw error;
            if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500 && error.status !== 429) {
              throw new RemoteError(`The server refused the run list (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}).`);
            }
            throw error;
          }
          bounded(answer, "runs");
          const page = field(answer, "runs"), next = field(answer, "nextOffset");
          if (!Array.isArray(page) || page.length > WATCH_PAGE) throw new RemoteError("Invalid runs response.");
          for (const item of page) {
            const row = validWatchRunRow(item);
            if (row === undefined) throw new RemoteError("Invalid runs response.");
            if (TERMINAL_STATUSES.includes(row.status)) rows.push(row);
          }
          if (next === null || next === undefined) break;
          if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= offset) throw new RemoteError("Invalid runs response.");
          offset = next;
        }
        return rows;
      };

      const checkExistingEvaluations = async (targetRunId: string): Promise<"yes" | "no" | "missing"> => {
        let answer: unknown;
        try {
          answer = await request(at(`/runs/${encodeURIComponent(targetRunId)}/evaluations`), token, {
            ...common, noun: "Evaluations", signal: activeSignal
          });
        } catch (error) {
          if (isAborted()) throw error;
          if (error instanceof RemoteStatusError && error.status === 404) return "missing";
          if (error instanceof RemoteStatusError && (error.status === 401 || error.status === 403)) {
            throw new RemoteError(`The server refused the request (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}).`);
          }
          throw error;
        }
        bounded(answer, "evaluations");
        const list = field(answer, "evaluations");
        if (!(field(answer, "protocol") === EVALUATIONS && Array.isArray(list) && list.length <= MAX_EVALUATIONS && list.every((item) => validEvaluation(item, targetRunId)))) {
          throw new RemoteError("Invalid evaluations response.");
        }
        return list.length > 0 ? "yes" : "no";
      };

      const reportRunError = (phase: "backfill" | "watch", targetRunId: string, message: string): void => {
        errors += 1;
        if (json) emit(jsonLine({ event: "error", phase, runId: targetRunId, message }, token, redact));
        else stderr(`error: ${human(`${targetRunId}: ${message}`)}\n`);
      };

      const evaluateRun = async (targetRunId: string, phase: "backfill" | "watch"): Promise<void> => {
        let answer: unknown;
        try {
          answer = await request(at(`/runs/${encodeURIComponent(targetRunId)}/evaluations`), token, {
            ...common, noun: "Evaluation", body: evalBody, respondAsync: false, acceptStatus: 201, idempotencyKey: randomUUID(),
            signal: activeSignal
          });
        } catch (error) {
          if (isAborted()) throw error;
          if (error instanceof RemoteStatusError) {
            if (error.status === 401 || error.status === 403 || error.status === 422) {
              const detail = error.serverMessage;
              throw new RemoteError(`The server refused the request (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`})${detail === undefined ? "." : `: ${human(detail, 200)}`}`);
            }
            const detail = error.serverMessage;
            reportRunError(phase, targetRunId, `HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}${detail === undefined ? "" : `: ${detail}`}`);
            return;
          }
          reportRunError(phase, targetRunId, error instanceof RemoteError ? error.message : "Evaluation request failed.");
          return;
        }
        bounded(answer, "evaluation");
        if (!validEvaluation(answer, targetRunId)) {
          reportRunError(phase, targetRunId, "Invalid evaluation response.");
          return;
        }
        evaluated += 1;
        if (field(answer, "passed") === true) passed += 1; else failed += 1;
        if (json) {
          emit(jsonLine({ event: "evaluated", phase, runId: targetRunId, evaluation: answer }, token, redact));
          return;
        }
        let out = `${human(`evaluated ${targetRunId}  ${field(answer, "id")}  score ${field(answer, "score")}  ${field(answer, "passed") === true ? "passed" : "failed"}`)}\n`;
        for (const judge of field(answer, "judges") as unknown[]) {
          out += `${human(`  ${field(judge, "id")}  ${field(judge, "kind")}  ${field(judge, "score")}  ${field(judge, "passed") === true ? "pass" : "fail"}  ${field(judge, "reason")}`)}\n`;
        }
        emit(out);
      };

      const processCandidate = async (targetRunId: string, phase: "backfill" | "watch"): Promise<"unevaluated" | "already_evaluated" | "missing" | "error"> => {
        let existing: "yes" | "no" | "missing";
        try { existing = await checkExistingEvaluations(targetRunId); }
        catch (error) {
          if (isAborted()) throw error;
          if (error instanceof RemoteError && !(error instanceof RemoteStatusError && error.status >= 500) && error.message.startsWith("The server refused the request")) throw error;
          reportRunError(phase, targetRunId, error instanceof RemoteError ? error.message : "Could not check existing evaluations.");
          return "error";
        }
        if (existing === "missing") return "missing";
        if (existing === "yes") {
          skippedAlreadyEvaluated += 1;
          if (json) emit(jsonLine({ event: "skipped", phase, runId: targetRunId, reason: "already_evaluated" }, token, redact));
          return "already_evaluated";
        }
        if (!shouldSampleRun(targetRunId, sampleRate, seed)) {
          skippedSample += 1;
          if (json) emit(jsonLine({ event: "skipped", phase, runId: targetRunId, reason: "sample", sampleRate, seed }, token, redact));
          else emit(`${human(`skipped ${targetRunId}  reason sample  (rate ${sampleRate})`)}\n`);
          return "unevaluated";
        }
        await evaluateRun(targetRunId, phase);
        return "unevaluated";
      };

      // Phase 1: Backfill latest N un-evaluated completed runs when --backfill is set.
      if (backfillCount !== undefined && !isAborted()) {
        let initialRuns: WatchRunRow[] = [];
        try { initialRuns = await listTerminalRuns(); }
        catch (error) {
          if (!isAborted()) throw error;
        }
        if (!isAborted()) {
          let unevaluatedFound = 0;
          for (const row of initialRuns) {
            if (isAborted() || reachedLimit() || unevaluatedFound >= backfillCount) break;
            if (seen.has(row.id)) continue;
            remember(row.id);
            let outcome: "unevaluated" | "already_evaluated" | "missing" | "error";
            try { outcome = await processCandidate(row.id, "backfill"); }
            catch (error) {
              if (isAborted()) break;
              throw error;
            }
            if (outcome === "unevaluated") unevaluatedFound += 1;
            if (reachedLimit()) break;
          }
          // Seed every initially-listed completed run before entering --watch so historical runs beyond --backfill are not re-scanned.
          if (watchMode) {
            for (const row of initialRuns) remember(row.id);
          }
        }
      }

      // Phase 2: Watch newly completed runs on each poll interval until --max-runs or AbortSignal/SIGINT.
      if (watchMode && !isAborted() && !reachedLimit()) {
        let baselineReady = backfillCount !== undefined;
        let outageNamed = false;
        while (!isAborted() && !reachedLimit()) {
          if (baselineReady) {
            await sleepFn(intervalMs, activeSignal);
            if (isAborted()) break;
          }
          let listed: WatchRunRow[] | undefined;
          try { listed = await listTerminalRuns(); }
          catch (error) {
            if (isAborted()) break;
            if (!retryableWatchError(error)) throw error;
            if (!outageNamed) { outageNamed = true; stderr(`note: ${human("server unreachable while polling runs; retrying.")}\n`); }
            if (!baselineReady) {
              await sleepFn(intervalMs, activeSignal);
              if (isAborted()) break;
            }
            continue;
          }
          if (outageNamed) { outageNamed = false; stderr(`note: ${human("server reachable again.")}\n`); }
          if (!baselineReady) {
            for (const row of listed) remember(row.id);
            baselineReady = true;
            continue;
          }
          const fresh = listed.filter((row) => !seen.has(row.id)).reverse();
          for (const row of fresh) {
            if (isAborted() || reachedLimit()) break;
            remember(row.id);
            try { await processCandidate(row.id, "watch"); }
            catch (error) {
              if (isAborted()) break;
              throw error;
            }
            if (reachedLimit()) break;
          }
        }
      }

      const stoppedReason: "completed" | "max_runs" | "aborted" = isAborted() ? "aborted" : reachedLimit() ? "max_runs" : "completed";
      const mode = watchMode && backfillCount !== undefined ? "backfill+watch" : watchMode ? "watch" : "backfill";
      if (json) {
        emit(jsonLine({
          event: "summary", mode, evaluated, passed, failed, skippedSample, skippedAlreadyEvaluated, errors, sampleRate, seed, stoppedReason
        }, token, redact));
      } else {
        emit(`${human(`summary: evaluated ${evaluated} (${passed} passed, ${failed} failed), skipped ${skippedSample} sampled, ${skippedAlreadyEvaluated} already evaluated, ${errors} errors`)}\n`);
      }
      if (stoppedReason === "aborted") return 130;
      return errors > 0 ? 1 : 0;
    }

    const runPath = `/runs/${encodeURIComponent(runId)}`;
    const missingRun = new RemoteError(`No run ${runId} on the server.`);

    if (verb === "evaluations") {
      let answer: unknown;
      try { answer = await request(at(`${runPath}/evaluations`), token, { ...common, noun: "Evaluations" }); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status === 404) throw missingRun;
        if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) throw new RemoteError(`The server refused the request (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}).`);
        throw error;
      }
      bounded(answer, "evaluations");
      const list = field(answer, "evaluations");
      if (!(field(answer, "protocol") === EVALUATIONS && Array.isArray(list) && list.length <= MAX_EVALUATIONS && list.every((item) => validEvaluation(item, runId)))) throw new RemoteError("Invalid evaluations response.");
      if (json) { emit(jsonLine(answer, token, redact)); return 0; }
      let out = list.length === 0 ? `(no evaluations for run ${human(runId)})\n` : "", shown = 0;
      for (const item of list) for (const judge of field(item, "judges") as unknown[]) {
        if (shown++ >= SHOWN_ROWS) continue;
        out += `${human(`${field(item, "createdAt")}  ${field(item, "id")}  ${field(judge, "id")}  ${field(judge, "score")}  ${field(judge, "passed") === true ? "pass" : "fail"}  ${field(judge, "reason")}`)}\n`;
      }
      if (shown > SHOWN_ROWS) out += `${shown - SHOWN_ROWS} more rows; use --json.\n`;
      emit(out);
      return 0;
    }

    // From here on a change is sent: the request carries `key`, and a lost answer prints how to repeat it.
    const check = verb === "evaluate" ? `Check with: omega runs evaluations ${shellWord(runId)} (same connection options).` : `Check with: omega datasets get ${shellWord(dataset)} (same connection options).`;
    lostHint = `The server's answer was lost, so the change may have been applied (Idempotency-Key ${key}). ${check}`;
    // The repeat pins the superstep the preview resolved, so the same key is sent with the same row.
    let again = "";
    const repeatFor = (pinned: number | undefined): void => {
      if (key === undefined) return;
      const extra = verb === "to-dataset" && superstep === undefined && pinned !== undefined ? ["--superstep", String(pinned)] : [];
      const words = [...args, ...extra].map(shellWord).join(" ");
      const command = `omega runs ${words}${projectAuthFlag(shellWord)}${givenKey === undefined ? ` --idempotency-key ${shellWord(key)}` : ""}`;
      again = command.length <= REPEAT_MAX && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, command) ? command
        : `the same command${givenKey === undefined ? ` with --idempotency-key ${shellWord(key)} added` : ""}`;
      repeat = `to apply it at most once, repeat it with the same key: ${again}`;
      // A 5xx releases the key (write-receipts.ts abandons the reservation on any error), so a repeat is a new request.
      repeatAfter5xx = `the server released the key with that error, so a repeat is a new request: check first, then repeat only if the change is missing: ${again}`;
    };
    repeatFor(undefined);
    /** The refusals every keyed write shares: in-flight, key conflicts. Anything else is the caller's. */
    const keyed4xx = (error: RemoteStatusError): void => {
      const code = error.code;
      if (error.status === 409 && code === "idempotency_in_flight") {
        repeat = `wait a moment, then repeat it with the same key to get the first request's answer: ${again}`;
        throw new KeyedRefusal(`A request with Idempotency-Key ${key} is still being handled (HTTP 409, idempotency_in_flight); its change may still be applied.`);
      }
      if (error.status === 422 && code === "idempotency_conflict") {
        throw new RemoteError(`Idempotency-Key ${key} was already used for a different request (HTTP 422, idempotency_conflict); nothing was changed: use a new --idempotency-key, or leave it out to send a fresh one.`);
      }
      if (error.status === 409 && code === "idempotency_conflict") {
        // The write ran, then its key's reservation had expired or changed: a repeat could apply it again.
        keyed = false;
        lostHint = `The server could not record this change under Idempotency-Key ${key} (HTTP 409, idempotency_conflict), so the change may have been applied. ${check}`;
        throw new Error(lostHint);
      }
    };

    if (verb === "evaluate") {
      const body = JSON.stringify({ evaluators: evaluators.map((ref) => ({ ref })) });
      let answer: unknown;
      sent = true;
      try { answer = await request(at(`${runPath}/evaluations`), token, { ...common, noun: "Evaluation", body, respondAsync: false, acceptStatus: 201, idempotencyKey: key! }); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
          if (error.status === 404) throw missingRun;
          keyed4xx(error);
          if (error.status === 409 && (error.code === "run_not_terminal" || error.code === "run_not_scorable")) {
            throw new RemoteError(`Run ${runId} cannot be evaluated (HTTP 409, ${error.code}): ${error.code === "run_not_terminal"
              ? "it must have succeeded, failed or been cancelled first" : "its stored output or workflow is unavailable on this server"}; nothing was changed.`);
          }
          // The server's own reason (an unknown name or version, or a judge that needs a row's reference output), masked and cut.
          const detail = error.serverMessage;
          throw new RemoteError(`The server refused the request (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}); nothing was changed${detail === undefined ? "." : `: ${human(detail, 200)}`}`);
        }
        throw error;
      }
      bounded(answer, "evaluation");
      if (!validEvaluation(answer, runId)) throw new RemoteError("Invalid evaluation response.");
      applied = true;
      if (json) { emit(jsonLine(answer, token, redact)); return 0; }
      let out = `${human(`evaluated ${runId}  ${field(answer, "id")}  score ${field(answer, "score")}  ${field(answer, "passed") === true ? "passed" : "failed"}`)}\n`;
      for (const judge of field(answer, "judges") as unknown[]) {
        out += `${human(`  ${field(judge, "id")}  ${field(judge, "kind")}  ${field(judge, "score")}  ${field(judge, "passed") === true ? "pass" : "fail"}  ${field(judge, "reason")}`)}\n`;
      }
      emit(out);
      return 0;
    }

    // to-dataset: read the step's preview (a read: nothing to repeat), then add that step, pinned to the superstep the
    // preview resolved, so the row kept is the one shown and a repeat sends the same body.
    const search = new URLSearchParams({ nodeId: node, ...(superstep === undefined ? {} : { superstep: String(superstep) }) });
    let previewed: unknown;
    try { previewed = await request(at(`${runPath}/test-row`, search.toString()), token, { ...common, noun: "Run" }); }
    catch (error) {
      if (error instanceof RemoteStatusError && error.status === 404) throw missingRun;
      if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
        throw new RemoteError(`The server refused the step preview (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}); check --node and --superstep against the run.`);
      }
      throw error;
    }
    bounded(previewed, "preview");
    if (!validPreview(previewed, runId, node, superstep)) throw new RemoteError("Invalid preview response.");
    const taken = field(field(previewed, "source"), "superstep") as number;
    const row = { input: field(previewed, "input"), output: field(previewed, "output") };
    // The step form (studio-protocol dataset.ts): the server builds the row from the step and keeps it as its source.
    const stepBody = JSON.stringify({ step: { runId, nodeId: node, superstep: taken } });
    if (dry) {
      if (json) emit(jsonLine({ dryRun: true, dataset, row: { ...row, source: field(previewed, "source") } }, token, redact));
      else emit(`${human(`Run ${runId} node ${node} superstep ${taken} would add to ${dataset} (nothing written):`)}\n${human(`input: ${JSON.stringify(row.input)}`)}\n${human(`expected: ${JSON.stringify(row.output)}`)}\n`);
      return 0;
    }
    repeatFor(taken);
    let answer: unknown;
    sent = true;
    try { answer = await request(at(`/datasets/${encodeURIComponent(dataset)}/rows`), token, { ...common, noun: "Dataset", body: stepBody, respondAsync: false, acceptStatus: 201, idempotencyKey: key! }); }
    catch (error) {
      if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500) {
        keyed4xx(error);
        // The server makes a missing dataset (datasets/store.ts add), so a 404 is the step's run.
        if (error.status === 404) throw new RemoteError(`No run ${runId} on the server (HTTP 404); nothing was added.`);
        throw new RemoteError(`The server refused the row (HTTP ${error.status}${error.code === undefined ? "" : `, ${error.code}`}); nothing was added.`);
      }
      throw error;
    }
    bounded(answer, "dataset row");
    if (!validAdded(answer, dataset, runId, node, taken)) throw new RemoteError("Invalid dataset row response.");
    applied = true;
    if (json) emit(jsonLine(answer, token, redact));
    else emit(`${human(`Took run ${runId} node ${node} superstep ${taken} as row ${field(field(answer, "row"), "id")} in ${dataset} (${field(answer, "rows")} rows).`)}\n`);
    return 0;
  } catch (error) {
    if (batchMode && signal?.aborted === true) return 130;
    const wide = (s: string) => human(s, REPEAT_MAX + 512);
    if (error instanceof UsageError) { stderr(`error: ${human(error.message)}\n`); return 2; }
    // Once the server answered a change and its answer checked out, a later refusal to print is about the output only.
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
    stderr(`error: ${human(error instanceof RemoteError ? error.message : "The request failed, timed out, or returned invalid JSON; check the connection and token file.")}\n`);
    return 1;
  } finally {
    if (stopSigint !== undefined) process.off("SIGINT", stopSigint);
  }
}
/** An answer that arrived but cannot be trusted (oversize, invalid), which after a change leaves its outcome unknown. */
function isLostRemote(error: unknown): boolean {
  return error instanceof RemoteError && !(error instanceof RemoteStatusError) && regExpTest(/^(Invalid (evaluation|dataset row) response|Server response exceeds)/, error.message);
}
