import { randomUUID } from "node:crypto";
import { regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { cutForDisplay } from "./display-cut.js";
import { BearerKeyCollision } from "./bearer-spellings.js";
import type { ExperimentCommandIo } from "./experiment-command.js";
import {
  experimentRemoteCommand, experimentSummary, field, finiteJson, JSON_TOO_LARGE, openExperimentConnection, readExperimentJson, RESPONSE_TOO_LARGE,
  ResponseError
} from "./experiment-remote.js";
import { StudioUsageError as UsageError } from "./studio-connection.js";

/** The command io, and the poll interval of `--wait` (default 2000 ms; tests shorten it). */
export interface ExperimentStartIo extends ExperimentCommandIo { readonly pollIntervalMs?: number }

export const EXPERIMENT_START_USAGE =
  "omega experiment start --dataset <name> --workflow <id> [--preset <id>[@<version>] | --no-preset] [--evaluator <name>[@<version>]]... [--name <text>] [--wait] [--idempotency-key <key>] [--server <url> --token-file <path>] [--timeout <s>] [--json]";

const VALUE_OPTIONS = ["--dataset", "--workflow", "--preset", "--name", "--server", "--token-file", "--timeout", "--idempotency-key"];
const FLAG_OPTIONS = ["--no-preset", "--wait", "--json"];
const DATASET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const EVALUATOR_REF = /^([a-z][a-z0-9-]{0,39})(?:@([1-9][0-9]{0,8}))?(?![\s\S])/;
/** What Studio's write receipts take as an Idempotency-Key: 1 to 255 visible ASCII characters. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}(?![\s\S])/;
const RESERVED_KEY = /^(?:batch-[0-9a-f]{64}-(?:0|[1-9][0-9]*)|p\.v1\..*)(?![\s\S])/;
const ERROR_CODE = /^[a-z][a-z_]{1,63}(?![\s\S])/;
const PRESET_REF = /^([^@]+)(?:@([1-9][0-9]{0,8}))?(?![\s\S])/;
const STATUSES = ["running", "completed", "interrupted"];
const NAME_LIMIT = 120;
const EVALUATOR_LIMIT = 20;
const DEFAULT_WAIT_SECONDS = 600;
const REQUEST_SECONDS = 30;

function requireUsage(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
/** Text with no terminal controls, cut for display, with the bearer masked. */
function plain(text: string, redact: (text: string) => string): string {
  return redact(cutForDisplay(redact(regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " ")), 240));
}

interface StartRequest {
  dataset: string; entry: string; preset?: { id: string; version?: number } | null; evaluators?: { ref: string }[]; name?: string;
}

function parseOptions(args: readonly string[]): { options: Map<string, string>; evaluators: string[] } {
  const options = new Map<string, string>(), evaluators: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    requireUsage(arg.startsWith("-"), "experiment start takes options only; see omega experiment --help.");
    if (arg === "--evaluator") {
      const value = args[++i];
      requireUsage(value !== undefined && value !== "" && !value.startsWith("--"), "An experiment option is missing its value.");
      evaluators.push(value);
      continue;
    }
    requireUsage((VALUE_OPTIONS.includes(arg) || FLAG_OPTIONS.includes(arg)) && !options.has(arg), "Unknown or repeated experiment option.");
    if (FLAG_OPTIONS.includes(arg)) { options.set(arg, "true"); continue; }
    const value = args[++i];
    requireUsage(value !== undefined && value !== "" && !value.startsWith("--"), "An experiment option is missing its value.");
    options.set(arg, value);
  }
  return { options, evaluators };
}

function buildRequest(options: ReadonlyMap<string, string>, evaluators: readonly string[]): StartRequest {
  const dataset = options.get("--dataset"), entry = options.get("--workflow");
  requireUsage(dataset !== undefined && regExpTest(DATASET_NAME, dataset),
    "--dataset <name> is required: 1 to 64 letters, digits, _ or -, starting with a letter or digit.");
  requireUsage(entry !== undefined && entry.trim() !== "" && entry.length <= 256, "--workflow <id> is required.");
  const request: StartRequest = { dataset, entry };
  const preset = options.get("--preset");
  requireUsage(preset === undefined || !options.has("--no-preset"), "Use --preset or --no-preset, not both.");
  if (preset !== undefined) {
    const match = regExpExec(PRESET_REF, preset);
    requireUsage(match !== null && match[1]!.trim() !== "" && match[1]!.length <= 200, "--preset takes <id> or <id>@<version> (a positive integer version).");
    request.preset = match[2] === undefined ? { id: match[1]! } : { id: match[1]!, version: Number(match[2]) };
  } else if (options.has("--no-preset")) request.preset = null;
  if (evaluators.length > 0) {
    requireUsage(evaluators.length <= EVALUATOR_LIMIT, `At most ${EVALUATOR_LIMIT} evaluators.`);
    requireUsage(evaluators.every((ref) => regExpTest(EVALUATOR_REF, ref)),
      "--evaluator takes a registry name (1 to 40 lowercase letters, digits or hyphens, starting with a letter) or name@version (a positive integer version of at most 9 digits).");
    request.evaluators = evaluators.map((ref) => ({ ref }));
  }
  const name = options.get("--name");
  if (name !== undefined) {
    requireUsage(name.trim() !== "" && name.length <= NAME_LIMIT, `--name takes text of 1 to ${NAME_LIMIT} characters.`);
    request.name = name.trim();
  }
  return request;
}

function idempotencyKey(options: ReadonlyMap<string, string>): string {
  const given = options.get("--idempotency-key");
  if (given === undefined) return randomUUID();
  requireUsage(regExpTest(IDEMPOTENCY_KEY, given) && !regExpTest(RESERVED_KEY, given),
    "--idempotency-key takes 1 to 255 visible ASCII characters, and not a batch-<sha256>-<n> or p.v1. key (reserved for Studio).");
  return given;
}

/** One shell word: left bare when plain, otherwise in single quotes. */
function shellWord(word: string): string {
  return regExpTest(/^[A-Za-z0-9_@%+=:,.\/-]+(?![\s\S])/, word) ? word : `'${regExpReplace(word, /'/g, "'\\''")}'`;
}

/** The answer to a start or a poll: an experiment of the right protocol with a known status; `target` pins the id. */
function validExperiment(answer: unknown, target?: string): boolean {
  const total = field(answer, "total");
  return finiteJson(answer) && field(answer, "protocol") === "studio-experiments/1" && experimentSummary(answer)
    && typeof total === "number" && Number.isSafeInteger(total) && total >= 0
    && (target === undefined || field(answer, "id") === target) && STATUSES.includes(field(answer, "status") as string);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * `omega experiment start`: one POST that starts an experiment on a hosted dataset, never retried. The POST carries an
 * Idempotency-Key (a fresh UUID, or --idempotency-key) that is printed with the exact repeat command whenever the answer
 * is unknown, so repeating it cannot start a second experiment. With `--wait` it then polls the experiment's list entry
 * (a small bounded read; a failed poll ends the wait, nothing is retried), reads the full experiment once at the end and
 * prints what `experiment get` prints. Exit 0 started (or completed), 1 failed / interrupted / timed out / invalid
 * answer, 2 usage, 130 stopped by Ctrl-C.
 */
export async function experimentStartCommand(args: readonly string[], io: ExperimentStartIo = {}): Promise<number> {
  const out = io.stdout ?? process.stdout, err = io.stderr ?? process.stderr;
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    out.write(`${EXPERIMENT_START_USAGE}\nStarts an experiment: the workflow runs on every row of the dataset. With --wait, --timeout is how long to wait (default ${DEFAULT_WAIT_SECONDS}); each request has ${REQUEST_SECONDS} seconds, and none runs past the wait. Without --wait, --timeout bounds the one request (default 30). The request carries an Idempotency-Key (a fresh UUID, or --idempotency-key); when its answer is unknown the key and the exact repeat command are printed, and repeating it never starts a second experiment. Nothing is retried automatically. Ctrl-C stops waiting and never cancels the experiment. Exit 1 if it ends interrupted.\n`);
    return 0;
  }
  let started: string | undefined, posted = false, repeat: string | undefined;
  let mask = (text: string): string => text;
  /** How to repeat the request safely: the same command with the same key. */
  const repeatHint = (): string => (repeat === undefined ? "" : ` To repeat this request without starting a second experiment: ${mask(repeat)}`);
  try {
    const { options, evaluators } = parseOptions(args);
    const request = buildRequest(options, evaluators);
    const key = idempotencyKey(options);
    const wait = options.has("--wait"), json = options.has("--json");
    let waitSeconds = DEFAULT_WAIT_SECONDS;
    if (wait && options.has("--timeout")) {
      waitSeconds = Number(options.get("--timeout"));
      requireUsage(Number.isFinite(waitSeconds) && waitSeconds > 0 && waitSeconds <= 86400, "Invalid --timeout seconds.");
    }
    const connection = await openExperimentConnection(options, wait ? REQUEST_SECONDS : undefined);
    const { url, collection, token, timeoutMs, redact, redactValue, serialized } = connection;
    mask = redact;
    const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
    repeat = ["omega experiment start", ...args, ...(options.has("--idempotency-key") ? [] : ["--idempotency-key", key])]
      .map((word, index) => (index === 0 ? word : shellWord(word))).join(" ");

    url.pathname = collection;
    posted = true;
    const response = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(request), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 202) {
      // Error bodies can carry secrets unrelated to this bearer. Report the status and the contract's fixed code, never the body.
      const body = await readExperimentJson(response).catch(() => undefined);
      const code = field(field(body, "error"), "code");
      const known = typeof code === "string" && regExpTest(ERROR_CODE, code) ? code : undefined;
      if (response.status === 409 && known === "idempotency_in_flight") {
        throw new ResponseError(`request_failed (HTTP 409, idempotency_in_flight): a request with this Idempotency-Key is still starting. Wait a moment, then repeat it with the same key.${repeatHint()}`);
      }
      if (response.status === 422 && known === "idempotency_conflict") {
        throw new ResponseError("request_failed (HTTP 422, idempotency_conflict): this Idempotency-Key was already used for a different request. Nothing new was started; use a new key (omit --idempotency-key, or pass another).");
      }
      const label = `request_failed (HTTP ${response.status}${known === undefined ? "" : `, ${known}`})`;
      throw new ResponseError(response.status >= 400 && response.status < 500 && known !== undefined
        ? `${label}. The experiment was not started.`
        : `${label}. The experiment was not confirmed started; check: omega experiment list.${repeatHint()}`);
    }
    const created = await readExperimentJson(response).catch(() => undefined);
    if (!validExperiment(created)) throw new ResponseError(`Invalid experiment response (invalid response). The experiment may have started; check: omega experiment list.${repeatHint()}`);
    const id = field(created, "id") as string;
    started = id;
    const status = field(created, "status") as string;
    if (!wait) {
      if (json) out.write(`${serialized(JSON.stringify(redactValue(created)))}\n`);
      else out.write(`experiment ${plain(id, redact)} ${plain(status, redact)} (${plain(String(field(created, "total")), redact)} rows)\n`);
      return 0;
    }

    if (!json) out.write(`experiment ${plain(id, redact)} ${plain(status, redact)}; waiting up to ${waitSeconds} s (Ctrl-C stops waiting, not the experiment)\n`);
    const stop = new AbortController();
    const onInterrupt = () => stop.abort();
    process.once("SIGINT", onInterrupt);
    const interval = typeof io.pollIntervalMs === "number" && io.pollIntervalMs > 0 ? io.pollIntervalMs : 2000;
    const deadline = performance.now() + waitSeconds * 1000;
    const shown = plain(id, redact);
    const stillRunning = (): number => {
      err.write(`experiment ${shown} is still running after ${waitSeconds} s. It keeps running; check: omega experiment get ${wordToCopy(shown, "ID")}\n`);
      return 1;
    };
    const interrupted = (): number => {
      err.write(`Stopped waiting. Experiment ${shown} keeps running; check: omega experiment get ${wordToCopy(shown, "ID")}\n`);
      return 130;
    };
    let finalStatus = status, latest: unknown = created;
    try {
      // The poll reads this experiment's entry in the list (dataset and entry filtered): a summary, never the rows' results.
      const pollUrl = new URL(url);
      pollUrl.pathname = collection;
      pollUrl.searchParams.set("dataset", request.dataset);
      pollUrl.searchParams.set("entry", request.entry);
      while (finalStatus === "running") {
        if (deadline - performance.now() <= 0) return stillRunning();
        await sleep(Math.min(interval, deadline - performance.now()), stop.signal);
        if (stop.signal.aborted) return interrupted();
        const left = deadline - performance.now();
        if (left <= 0) return stillRunning();
        const capped = left <= timeoutMs;
        let answer: unknown;
        try {
          const poll = await fetch(pollUrl, { method: "GET", headers, redirect: "manual",
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, Math.ceil(left))))]) });
          if (poll.status !== 200) {
            await poll.body?.cancel().catch(() => undefined);
            throw new ResponseError(`request_failed (HTTP ${poll.status}) while waiting`);
          }
          answer = await readExperimentJson(poll);
        } catch (error) {
          if (stop.signal.aborted) return interrupted();
          // A request cut at the time left is the wait limit, not a failure.
          if (capped && !(error instanceof ResponseError) && !(error instanceof SyntaxError)) return stillRunning();
          throw error;
        }
        const rows = field(answer, "experiments");
        if (!finiteJson(answer) || field(answer, "protocol") !== "studio-experiments/1" || !Array.isArray(rows)) {
          throw new ResponseError("Invalid experiment response (invalid response) while waiting");
        }
        const mine = rows.find((row) => field(row, "id") === id);
        if (!validExperiment(mine, id)) throw new ResponseError("Invalid experiment response (invalid response) while waiting");
        latest = mine;
        finalStatus = field(mine, "status") as string;
      }
    } finally { process.removeListener("SIGINT", onInterrupt); }

    // Print what `experiment get` prints (same connection flags, so the same server and token).
    const get = ["get", id, ...["--server", "--token-file"].flatMap((flag) => (options.has(flag) ? [flag, options.get(flag)!] : [])), ...(json ? ["--json"] : [])];
    let getError = "";
    const printed = await experimentRemoteCommand(get, { ...io, stderr: { write: (chunk: string | Uint8Array) => { getError += String(chunk); return true; } } });
    if (printed !== 0) {
      if (!getError.includes(RESPONSE_TOO_LARGE) && !getError.includes(JSON_TOO_LARGE)) { err.write(getError); return printed; }
      // The results are over the read cap: print the summary that was polled, and where to read the rest.
      // Text reads stop at 1 MiB and `get --json` reads up to 64 MiB, so point text mode there; past 64 MiB there is no CLI read.
      const guidance = json ? "The full results are over the 64 MiB JSON read limit; stdout has the summary the wait read."
        : `The full results are over the 1 MiB read limit; read them with: omega experiment get ${wordToCopy(shown, "ID")} --json`;
      const cell = (name: string): string => { const value = field(latest, name); return plain(value === null || value === undefined ? "-" : String(value), redact); };
      if (json) { out.write(`${serialized(JSON.stringify(redactValue(latest)))}\n`); err.write(`${guidance}\n`); }
      else out.write(`experiment ${shown} ${plain(finalStatus, redact)}  done: ${cell("done")}/${cell("total")}  score: ${cell("score")}  passed: ${cell("passed")}\n${guidance}\n`);
    }
    return finalStatus === "completed" ? 0 : 1;
  } catch (error) {
    const shown = started === undefined ? "" : plain(started, mask);
    if (error instanceof UsageError) { err.write(`experiment: ${error.message}\n`); return 2; }
    if (error instanceof ResponseError || error instanceof BearerKeyCollision) {
      const target = started === undefined ? "" : ` Experiment ${shown} may still be running; check: omega experiment get ${wordToCopy(shown, "ID")}`;
      err.write(`experiment: ${error.message}${target}\n`);
      return 1;
    }
    err.write(started !== undefined
      ? `experiment: the request failed or timed out while waiting. Experiment ${shown} may still be running; check: omega experiment get ${wordToCopy(shown, "ID")}\n`
      : posted ? `experiment: the request failed or timed out. The experiment may have started; check: omega experiment list.${repeatHint()}\n`
        : "experiment: token file could not be read.\n");
    return 1;
  }
}
import { wordToCopy } from "./copy-line.js";
