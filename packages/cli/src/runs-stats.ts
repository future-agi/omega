import { boundedJson, jsonLine, RemoteError, RemoteStatusError, RunListRefusal, UsageError } from "./runs-remote.js";
import { projectAuthFlag, projectAuthHint } from "./runs-project-auth.js";
import { regExpReplace, regExpTest } from "./own-fields.js";
import {
  addressable, CONCURRENCY_DEFAULT, duration, percentile, CONCURRENCY_MAX, connectRuns, count, createRunsOutput, csvField, dayOf, ENTRY_ID, field, finite, first, integerOption, MAX_RUNS_DEFAULT, MAX_RUNS_MAX,
  object, parseRunsOptions, pooled, readTotalsAnswer, readWindow, requireValue, STATUSES, table, TIMEOUT_DEFAULT, TIMEOUT_MAX, UNREADABLE_NAMED, whenOf,
  byCause, REFUSED_RUNS_HINT, refusalText, runsReportRefusal, runsReportRefusalText, type RunsConnection, type RunsCostIo, type TotalsRefusal
} from "./runs-cost.js";

/**
 * `omega runs stats`: latency, error rate and tokens of the runs of a window, read from a Studio server with the two routes
 * `omega runs cost` reads (GET /studio/v1/runs, then GET /studio/v1/runs/{id}/totals for each run), and gated for CI.
 * A run's latency is its wall time, its totals' `wallMs`: the run's first recorded event to its last (time waiting for a
 * person included), counted only when the totals have an `endedAt`. Cancelled runs are left out of latency percentiles
 * (`runs list --filter` does give them a latency, a per-run value it can match on). Its tokens
 * are the totals' input, and output plus reasoning; its models are the totals' `models`. Percentiles are nearest-rank: the
 * value at rank ceil(p * n) of the n ascending values.
 *
 * A finished run is succeeded, failed or interrupted (Studio reports a run whose worker went away as interrupted, so it
 * counts as a failure). Finished runs make the error rate's denominator, the --min-runs count and the latency population.
 * Cancelled and refused runs are counted and shown, and left out of all three (a refused run is a refusal, not an error).
 *
 * Exit codes: 0 ok, 1 a gate is breached or cannot be confirmed (fewer finished runs than --min-runs, a window cut by
 * --max-runs or a run list that shrank while it was paged, a finished run whose totals were unreadable or have no timing
 * under a latency gate, or no run to take the value from), 2 a usage error (checked before any request), 3 the server
 * could not be reached or answered something unreadable for the run list. Every check that can give exit 1 has an entry
 * in --json `gates`, and exit 1 comes with at least one entry that is not ok, or, when the server refused the totals of
 * every run in the window with 403, with a RUNS_REPORT_UNREADABLE refusal (`code`, `cause`, `next`) in place of the table.
 */
export const RUNS_STATS_USAGE =
  "omega runs stats [--since <30m|24h|7d|ISO>] [--until <duration|ISO>] [--by entry|day|status|model] [--entry <id>] [--status <s>] [--json | --csv] [--max-runs <n>] [--concurrency <n>] [--timeout <s>] [--server <url> --token-file <path> [--project-auth-file <path>]] [--max-p50 <s>] [--max-p95 <s>] [--max-p99 <s>] [--max-error-rate <0..1>] [--min-runs <n>]";

/** `omega runs stats --help` leads with this line and ends with the example (cli-subcommand-help.ts renders the page). */
export const RUNS_STATS_HELP_LEAD = "Latency, error rate and token totals for a window of Studio runs; gates exit 1 for CI.";
export const RUNS_STATS_HELP_EXAMPLE = "Example: omega runs stats --since 1h --max-p95 30 --max-error-rate 0.05";

const VALUE_OPTIONS = ["--since", "--until", "--by", "--entry", "--status", "--max-runs", "--concurrency", "--timeout", "--server", "--token-file",
  "--max-p50", "--max-p95", "--max-p99", "--max-error-rate", "--min-runs"];
const FLAG_OPTIONS = ["--json", "--csv"];
const GROUPINGS = ["entry", "day", "status", "model"];
/**
 * A run in one of these has finished with an outcome: it counts in the error rate, --min-runs and the latency. Interrupted
 * is a failure: Studio reports a crashed worker that way. Cancelled is stopped but not finished; queued, running, paused and
 * waiting are not finished.
 */
const FINISHED = ["succeeded", "failed", "interrupted"];
/** A run in one of these has stopped: its totals are final. A refused run stopped at a refusal (its own bucket, not an error). */
const STOPPED = ["succeeded", "failed", "refused", "cancelled", "interrupted"];
/**
 * The statuses `--status` takes and the human table's columns, in Studio's order: Studio's statuses with `refused` after
 * `failed`. The CSV columns keep STATUSES, so a CSV reader's columns stay where they were.
 */
const STATS_STATUSES = [...STATUSES.slice(0, STATUSES.indexOf("failed") + 1), "refused", ...STATUSES.slice(STATUSES.indexOf("failed") + 1)];
/** Groups of --by model: totals that name no model, a model name that is empty, and totals that could not be read. */
const NO_MODEL = "(none)", UNNAMED_MODEL = "(unnamed)", UNKNOWN_MODEL = "(unknown)", NO_NAME_LIMIT = 1000;
const MIN_RUNS_MAX = 1_000_000;

interface StatsRun {
  readonly id: string; readonly entry: string; readonly status: string; readonly day: string; readonly models: readonly string[];
  readonly tokensIn: number; readonly tokensOut: number;
  /** The totals' wallMs when the run is finished; null when its totals have no endedAt or no usable wallMs. */
  readonly durationMs: number | null;
  /** Totals could not be read. */
  readonly unreadable: boolean;
  /** Why not, when the server refused the read: `HTTP 403, decision runs:read: "<reason>"`. */
  readonly cause: string | undefined;
}
interface Totals { readonly tokensIn: number; readonly tokensOut: number; readonly models: readonly string[]; readonly durationMs: number | null }
interface Group {
  runs: number; statuses: Map<string, number>; finished: number; failed: number; interrupted: number; cancelled: number;
  /** Runs a refusal stopped: counted and shown, outside the error rate, --min-runs and the latency. */
  refused: number; errorRate: number | null; timed: number;
  /** Stopped runs counted in `runs` whose totals could not be read, as `omega runs cost` marks them in RUNS. */
  unreadable: number;
  p50Ms: number | null; p95Ms: number | null; p99Ms: number | null; maxMs: number | null; tokensIn: number; tokensOut: number;
}
interface Gate { readonly gate: string; readonly ok: boolean; readonly value: number | null; readonly limit: number; readonly reason: string | null }

/** The stats-relevant part of StudioRunTotals (packages/studio-protocol/src/run-totals.ts), or undefined when the answer is not one. */
function readTotals(answer: unknown, id: string, human: (text: string) => string): Totals | undefined {
  if (!(boundedJson(answer) && object(answer) && field(answer, "runId") === id)) return undefined;
  const tokens = field(answer, "tokens"), models = field(answer, "models"), started = field(answer, "startedAt"), ended = field(answer, "endedAt");
  const wall = field(answer, "wallMs");
  const input = field(tokens, "input"), output = field(tokens, "output"), reasoning = field(tokens, "reasoning");
  if (!(count(input) && count(output) && count(reasoning) && Array.isArray(models)
    && (started === null || typeof started === "string") && (ended === null || typeof ended === "string"))) return undefined;
  // Thinking tokens are generated and billed at the output rate, so they count as output, as `runs cost` counts them.
  // A model name that is empty (or not a string) is not a name: the run goes to (unnamed), and its timing and tokens still count.
  // Latency is the totals' wallMs, the run's first recorded event to its last (run-totals.ts), as `runs cost` and
  // `runs list --filter` read it; startedAt has no defined meaning there, so endedAt minus startedAt is never used. A run
  // whose totals have no endedAt (still live, or never started), or no usable wallMs, has no timing.
  return { tokensIn: input, tokensOut: output + reasoning, models: [...new Set((models as unknown[]).map((m) => typeof m === "string" && m.length > 0 ? human(m) : UNNAMED_MODEL))],
    durationMs: typeof ended === "string" && finite(wall) ? wall : null };
}

function groupOf(runs: readonly StatsRun[]): Group {
  const statuses = new Map<string, number>(), durations: number[] = [];
  let finished = 0, failed = 0, interrupted = 0, cancelled = 0, refused = 0, tokensIn = 0, tokensOut = 0, unreadable = 0;
  for (const run of runs) {
    statuses.set(run.status, (statuses.get(run.status) ?? 0) + 1);
    if (run.unreadable && STOPPED.includes(run.status)) unreadable += 1;
    tokensIn += run.tokensIn; tokensOut += run.tokensOut;
    if (run.status === "cancelled") cancelled += 1;
    if (run.status === "refused") refused += 1;
    if (!FINISHED.includes(run.status)) continue;
    finished += 1;
    if (run.status === "failed") failed += 1; else if (run.status === "interrupted") interrupted += 1;
    if (run.durationMs !== null) durations.push(run.durationMs);
  }
  durations.sort((a, b) => a - b);
  // The rate is (failed + interrupted) / (succeeded + failed + interrupted): cancelled and refused runs are shown but left out of it.
  return { runs: runs.length, statuses, finished, failed, interrupted, cancelled, refused, errorRate: finished === 0 ? null : (failed + interrupted) / finished, timed: durations.length, unreadable,
    p50Ms: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95), p99Ms: percentile(durations, 0.99), maxMs: durations[durations.length - 1] ?? null, tokensIn, tokensOut };
}
const seconds = (ms: number): string => `${Number((ms / 1000).toFixed(3))}s`;
const percent = (rate: number | null): string => rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
/** A minute in UTC, as "2026-03-10 11:00Z". */
const minuteOf = (ms: number): string => { const iso = new Date(ms).toISOString(); return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`; };
/** A window as "<start> to <end>", the end's date left out when it is the start's. */
const windowText = (from: number, to: number): string => {
  const start = minuteOf(from), end = minuteOf(to);
  return `${start} to ${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end}`;
};
/** The --since an empty window's hint offers: the first of these longer than the window. */
const WIDER: ReadonlyArray<readonly [string, number]> = [["24h", 86_400_000], ["7d", 604_800_000], ["30d", 2_592_000_000]];
/** One shell word of a next-step hint: bare when plain, else single-quoted (the rule threads admin's next-step hints use). */
const hintWord = (value: string): string => regExpTest(/^[A-Za-z0-9_\/.:@%+=,~-]+(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`;
/**
 * A next-step command over the connection this run used: the flag pair as given, one shell word each; the environment pair
 * by name and a profile as a note, with no flags (the output boundary would mask a token-named variable's path).
 */
const withConnection = (connection: RunsConnection, command: string): string => connection.source === "flags"
  ? `${command} --server ${hintWord(connection.server)} --token-file ${hintWord(connection.tokenFile)}${projectAuthFlag(hintWord)}`
  : connection.source === "environment" ? `${command} (uses OMEGA_RUNS_SERVER / OMEGA_RUNS_TOKEN_FILE)` : `${command} (uses the active profile)`;

export async function runsStatsCommand(args: readonly string[], io: RunsCostIo = {}): Promise<number> {
  const { stderr, redact, human, emit, arm } = createRunsOutput(io, "Stats");
  let usage = false;
  try {
    const { options, repeated: groupings } = parseRunsOptions(args, "stats", VALUE_OPTIONS, FLAG_OPTIONS, "--by", human);
    requireValue(!(options.has("--json") && options.has("--csv")), "Choose one: --json or --csv.");
    requireValue(groupings.length <= 2 && new Set(groupings).size === groupings.length, "--by may be given at most twice, with two different groupings.");
    for (const by of groupings) requireValue(GROUPINGS.includes(by), "--by must be entry, day, status or model.");
    const by = groupings.length === 0 ? ["entry"] : groupings;
    const entry = options.get("--entry"), status = options.get("--status");
    requireValue(entry === undefined || regExpTest(ENTRY_ID, entry), "--entry must be an entry id: a letter or digit, then up to 63 letters, digits, '_', '.' or '-'.");
    requireValue(status === undefined || STATS_STATUSES.includes(status) || status === "waiting_for_input", `--status must be one of ${STATS_STATUSES.join(", ")}.`);
    const serverStatus = status === "waiting_for_input" ? "waiting" : status;
    const maxRuns = integerOption(options.get("--max-runs"), "--max-runs", 1, MAX_RUNS_MAX, MAX_RUNS_DEFAULT);
    const concurrency = integerOption(options.get("--concurrency"), "--concurrency", 1, CONCURRENCY_MAX, CONCURRENCY_DEFAULT);
    const timeoutMs = integerOption(options.get("--timeout"), "--timeout", 1, TIMEOUT_MAX, TIMEOUT_DEFAULT) * 1000;
    // Gates: a latency limit in seconds (to a millisecond), an error-rate limit from 0 to 1 (to a millionth), a count of finished runs.
    const latencyGates = ([["--max-p50", "p50"], ["--max-p95", "p95"], ["--max-p99", "p99"]] as const).flatMap(([flag, name]) => {
      const given = options.get(flag);
      requireValue(given === undefined || regExpTest(/^\d{1,7}(?:\.\d{1,3})?(?![\s\S])/, given), `${flag} must be a non-negative number of seconds, such as 30 or 2.5.`);
      return given === undefined ? [] : [{ flag, name, given, limitMs: Math.round(Number(given) * 1000) }];
    });
    const rateText = options.get("--max-error-rate");
    requireValue(rateText === undefined || regExpTest(/^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)(?![\s\S])/, rateText), "--max-error-rate must be a fraction from 0 to 1, such as 0.05.");
    const rateLimitMicro = rateText === undefined ? undefined : Math.round(Number(rateText) * 1_000_000);
    const gated = latencyGates.length > 0 || rateText !== undefined || options.has("--min-runs");
    const minRuns = integerOption(options.get("--min-runs"), "--min-runs", 1, MIN_RUNS_MAX, 1);
    const now = Date.now();
    const sinceMs = whenOf(options.get("--since") ?? "24h", "--since", now);
    const until = options.has("--until") ? whenOf(options.get("--until")!, "--until", now) : now;
    requireValue(sinceMs < until, "--since must be before --until.");
    const window = { since: new Date(sinceMs).toISOString(), until: new Date(until).toISOString() };

    const connection = await connectRuns(options, arm);
    usage = true; // Everything past here is about the server: a failure is exit 3.

    // 1. The window's runs, newest first, from the run list.
    // A refused run list is not an empty window: it says so, with the status and the server's own reason.
    const { selected, truncated, ordered, shrank } = await readWindow(connection, { serverStatus, entry, sinceMs, until, maxRuns, timeoutMs }).catch((error: unknown) => {
      if (!(error instanceof RemoteStatusError && (error.status === 401 || error.status === 403))) throw error;
      throw new RunListRefusal(error.status, error.serverMessage, error.status === 401 ? projectAuthHint(connection.source, error.code) : undefined);
    });

    // 2. Each run's totals, a bounded number at a time. A run whose totals cannot be read is counted, never dropped.
    // A refused read keeps the server's status, decision and reason, so the run is named with why it was not read.
    const results: Array<StatsRun | undefined> = new Array<StatsRun | undefined>(selected.length).fill(undefined);
    let refused403 = false, refusedCount = 0;
    await pooled(selected.length, concurrency, async (index) => {
      const run = selected[index]!;
      let refusal: TotalsRefusal | undefined;
      const totals = addressable(run.id) ? readTotals(await readTotalsAnswer(connection, run.id, timeoutMs, (given) => { refusal = given; }), run.id, human) : undefined;
      if (totals === undefined && refusal?.status === 403) { refused403 = true; refusedCount += 1; }
      results[index] = { id: human(run.id), entry: run.entry === null ? "(none)" : human(run.entry), status: human(run.status), day: dayOf(run.createdAt),
        models: totals === undefined ? [UNKNOWN_MODEL] : totals.models.length === 0 ? [NO_MODEL] : totals.models, tokensIn: totals?.tokensIn ?? 0, tokensOut: totals?.tokensOut ?? 0,
        durationMs: totals?.durationMs ?? null, unreadable: totals === undefined, cause: totals === undefined && refusal !== undefined ? refusalText(refusal, human) : undefined };
    });
    const runs = results.filter((run): run is StatsRun => run !== undefined);
    const unreadableRuns = runs.filter((run) => run.unreadable && STOPPED.includes(run.status)), unreadable = unreadableRuns.map((run) => run.id);
    const noTotalsRuns = runs.filter((run) => run.unreadable && !STOPPED.includes(run.status));
    const finishedRuns = runs.filter((run) => FINISHED.includes(run.status));
    const noTiming = finishedRuns.filter((run) => run.durationMs === null);
    const noTimingReadable = noTiming.filter((run) => !run.unreadable).map((run) => run.id);
    const unreadableFinished = noTiming.filter((run) => run.unreadable).map((run) => run.id);
    // Every run of the window refused with 403: no data to print, so a refusal takes the table's place.
    const reportRefusal = runs.length > 0 && refusedCount === runs.length ? runsReportRefusal("stats", refusedCount) : undefined;

    // 3. Group, total and print.
    const keysOf = (run: StatsRun): string[] => {
      let keys: string[] = [""];
      for (const name of by) {
        const parts = name === "entry" ? [run.entry] : name === "day" ? [run.day] : name === "status" ? [run.status] : run.models;
        keys = keys.flatMap((key) => parts.map((part) => key === "" ? part : `${key} / ${part}`));
      }
      return keys;
    };
    const grouped = new Map<string, StatsRun[]>();
    for (const run of runs) {
      for (const key of keysOf(run)) {
        const members = grouped.get(key);
        if (members === undefined) grouped.set(key, [run]); else members.push(run);
      }
    }
    const groups = [...grouped].map(([key, members]) => ({ key, ...groupOf(members) })).sort((a, b) => b.runs - a.runs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const total = groupOf(runs);
    const toJson = (group: Group & { key?: string }) => ({ ...(group.key === undefined ? {} : { key: group.key }), runs: group.runs, statuses: Object.fromEntries([...group.statuses].sort(([a], [b]) => a < b ? -1 : 1)),
      finished: group.finished, failed: group.failed, interrupted: group.interrupted, cancelled: group.cancelled, refused: group.refused, errorRate: group.errorRate, timed: group.timed, p50Ms: group.p50Ms, p95Ms: group.p95Ms,
      p99Ms: group.p99Ms, maxMs: group.maxMs, tokensIn: group.tokensIn, tokensOut: group.tokensOut, tokensTotal: group.tokensIn + group.tokensOut });

    // 4. The gates, all on the window's total row.
    // Each check that can give exit 1 is one entry, with the lines that failed it; the exit code and the stderr lines come
    // from these entries only, so an exit 1 always has an entry that is not ok. A value that is null (no finished run to take
    // it from) fails with the --min-runs line, which is then always failing too, as --min-runs is at least 1.
    const verdicts: Gate[] = [], failed = new Set<string>();
    const verdict = (gate: string, value: number | null, limit: number, reasons: readonly string[]): void => {
      verdicts.push({ gate, ok: reasons.length === 0, value, limit, reason: reasons.length === 0 ? null : reasons.join(" ") });
      for (const reason of reasons) failed.add(reason); // A line shared by several gates (latency cannot be confirmed) prints once.
    };
    if (gated) {
      // No finished run at all: one line says so, with the --min-runs in force, and names the value gates given, which had
      // nothing to read (the same line is each one's reason, so it prints once).
      const valueFlags = [...latencyGates.map((gate) => gate.flag), ...(rateText === undefined ? [] : ["--max-error-rate"])];
      const skipped = valueFlags.length === 0 ? ""
        : `; ${valueFlags.length === 1 ? valueFlags[0]! : `${valueFlags.slice(0, -1).join(", ")} and ${valueFlags[valueFlags.length - 1]!}`} ${valueFlags.length === 1 ? "was" : "were"} not evaluated`;
      const none = `Gate failed: no finished runs in the window (${options.has("--min-runs") ? `--min-runs ${minRuns}` : "--min-runs defaults to 1"})${skipped}.`;
      const fewer = total.finished === 0 ? [none]
        : total.finished < minRuns ? [`Gate failed: ${plural(total.finished, "finished run", "finished runs")}, fewer than --min-runs ${minRuns}.`] : [];
      const noValue = fewer.length > 0 ? fewer : ["Gate failed: no finished run in the window to take the value from."];
      verdict("min-runs", total.finished, minRuns, fewer);
      verdict("window", selected.length, maxRuns, [
        ...(truncated ? [`Gate failed: the window holds more runs than --max-runs ${maxRuns}, so the stats are partial.`] : []),
        ...(shrank !== undefined ? ["Gate failed: runs left the run list while it was read, so the stats may be partial."] : [])
      ]);
      const unconfirmed = [
        ...(unreadableFinished.length > 0 ? [`Gate failed: ${plural(unreadableFinished.length, "finished run", "finished runs")} could not be read, so the latency gates cannot be confirmed.`] : []),
        ...(noTimingReadable.length > 0
          ? [`Gate failed: ${noTimingReadable.length === 1 ? "1 finished run has" : `${noTimingReadable.length} finished runs have`} no timing, so the latency gates cannot be confirmed.`] : [])
      ];
      for (const gate of latencyGates) {
        const value = gate.name === "p50" ? total.p50Ms : gate.name === "p95" ? total.p95Ms : total.p99Ms;
        const over = value !== null && value > gate.limitMs ? [`Gate failed: ${gate.name} latency ${seconds(value)} is over ${gate.flag} ${gate.given}s.`] : [];
        verdict(gate.flag.slice(2), value, gate.limitMs, value === null && unconfirmed.length === 0 ? noValue : [...unconfirmed, ...over]);
      }
      if (rateText !== undefined && rateLimitMicro !== undefined) {
        // Integer arithmetic: (failed + interrupted) / finished against a limit in millionths, so a rate at the limit passes.
        const rate = total.errorRate, failing = total.failed + total.interrupted;
        const over = rate !== null && failing * 1_000_000 > rateLimitMicro * total.finished ? [`Gate failed: error rate ${Number(rate.toFixed(6))} is over --max-error-rate ${rateText}.`] : [];
        verdict("max-error-rate", rate, Number(rateText), rate === null ? noValue : over);
      }
    }
    const failures = [...failed];

    const truncatedNote = `Truncated: only the newest ${selected.length} runs of the window were read (--max-runs ${maxRuns}); older runs are not in these totals.`;
    const notes: string[] = [];
    if (!ordered) notes.push("The server's run list was not newest-first, so every page was read.");
    if (shrank !== undefined && !gated) notes.push(`The run list's total fell from ${shrank.from} to ${shrank.to} while it was read, so runs may be missing from these stats.`);
    if (options.has("--json")) {
      emit(jsonLine({ window, groups: groups.map(toJson), total: toJson(total), truncated, unreadable: unreadable.length,
        noTiming: { count: noTiming.length, runs: first(noTiming.map((run) => run.id), NO_NAME_LIMIT) }, unconfirmed: shrank !== undefined, gates: verdicts,
        ...(refusedCount > 0 ? { refused: refusedCount } : {}), ...(reportRefusal ?? {}) }, connection.token, redact));
      if (truncated) notes.push(truncatedNote);
    } else if (reportRefusal !== undefined) {
      // No table and no CSV rows: the refusal below says why.
      if (truncated) notes.push(truncatedNote);
    } else if (options.has("--csv")) {
      // One column per status Studio reports, always all of them so the columns never move, and a TOTAL row last.
      const row = (label: string, g: Group) => [csvField(label), g.runs, g.finished, ...STATUSES.map((s) => g.statuses.get(s) ?? 0), g.errorRate ?? "", g.p50Ms ?? "", g.p95Ms ?? "",
        g.p99Ms ?? "", g.maxMs ?? "", g.tokensIn, g.tokensOut, g.tokensIn + g.tokensOut].join(",");
      const lines = [`group,runs,finished,${STATUSES.join(",")},error_rate,p50_ms,p95_ms,p99_ms,max_ms,tokens_in,tokens_out,tokens_total`, ...groups.map((g) => row(g.key, g)), row("TOTAL", total)];
      emit(`${lines.join("\r\n")}\r\n`);
      if (truncated) notes.push(truncatedNote);
    } else if (runs.length === 0) {
      // An empty window says so, and how to go on over the connection this run used, instead of a table of zeros (--json
      // and --csv keep their shape). The window is named as it was asked for: "last 1h" for a duration back from now.
      // A restrictive runs:search filter also gives an empty list, so it names the permissions a scoped identity needs.
      const sinceText = options.get("--since") ?? "24h", untilText = options.get("--until");
      const label = untilText === undefined && regExpTest(/^[1-9]\d{0,5}[mhd](?![\s\S])/, sinceText) ? `last ${sinceText}`
        : `--since ${sinceText}${untilText === undefined ? "" : ` --until ${untilText}`}`;
      const wider = WIDER.find(([, ms]) => ms > until - sinceMs);
      emit(`${human(`Run stats for ${windowText(sinceMs, until)} (${label}) on ${connection.server}: no runs were visible to this caller in this window.`, 2048)}\n`
        + `${human(`Widen it with ${wider === undefined ? "an earlier --since" : `--since ${wider[0]}`}, or list runs as the same caller (GET /studio/v1/runs): ${withConnection(connection, "omega runs list")}`, 2048)}\n`
        + "If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.\n");
    } else {
      // A column for each status present in the window, in Studio's order, so a narrow window keeps a narrow table.
      const present = STATS_STATUSES.filter((s) => total.statuses.has(s));
      // RUNS marks the runs whose totals could not be read, as `omega runs cost` does: `2 (1 unreadable)`.
      const cells = (label: string, g: Group) => [label, g.unreadable > 0 ? `${g.runs} (${g.unreadable} unreadable)` : String(g.runs), String(g.finished), ...present.map((s) => String(g.statuses.get(s) ?? 0)), percent(g.errorRate), duration(g.p50Ms),
        duration(g.p95Ms), duration(g.p99Ms), duration(g.maxMs), String(g.tokensIn), String(g.tokensOut), String(g.tokensIn + g.tokensOut)];
      const header = ["GROUP", "RUNS", "FINISHED", ...present.map((s) => s.toUpperCase()), "ERROR RATE", "P50", "P95", "P99", "MAX", "TOKENS IN", "TOKENS OUT", "TOKENS TOTAL"];
      let out = `Run stats for ${window.since} to ${window.until}, by ${by.join(" and ")}\n`;
      out += `${table([header, ...groups.map((g) => cells(g.key, g)), cells("TOTAL", total)], header.map((_cell, column) => column > 0))}\n`;
      if (truncated) out += `${truncatedNote}\n`;
      emit(out);
    }
    for (const note of notes) stderr(`${note}\n`);
    const named = (ids: readonly string[]): string => `${first(ids, UNREADABLE_NAMED).join(", ")}${ids.length > UNREADABLE_NAMED ? `, and ${ids.length - UNREADABLE_NAMED} more` : ""}`;
    // One line per refusal the server gave (status, decision and reason), then the runs with no refusal to name.
    for (const { cause, ids } of byCause(unreadableRuns)) {
      stderr(`${plural(ids.length, "run", "runs")} could not be read${cause === undefined ? "" : ` (${cause})`}; ${ids.length === 1 ? "it counts" : "each counts"} only by its listed status (succeeded, failed or interrupted in the error rate and --min-runs, cancelled in neither) and has no latency, tokens or models: ${named(ids)}.\n`);
    }
    if (noTimingReadable.length > 0) {
      stderr(`${noTimingReadable.length === 1 ? "1 finished run has" : `${noTimingReadable.length} finished runs have`} no timing and ${noTimingReadable.length === 1 ? "is" : "are"} left out of the latency percentiles: ${named(noTimingReadable)}.\n`);
    }
    for (const { cause, ids } of byCause(noTotalsRuns)) {
      stderr(`${plural(ids.length, "run", "runs")} still in progress had no readable totals${cause === undefined ? "" : ` (${cause})`}, so their tokens and models are not included: ${named(ids)}.\n`);
    }
    if (refused403) stderr(`${REFUSED_RUNS_HINT}\n`);
    for (const failure of failures) stderr(`${failure}\n`);
    if (reportRefusal !== undefined) { stderr(runsReportRefusalText(reportRefusal)); return 1; }
    return verdicts.some((entry) => !entry.ok) ? 1 : 0;
  } catch (error) {
    const isUsage = error instanceof UsageError;
    const message = isUsage || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    stderr(`error: ${human(message, 2000)}\n`);
    if (error instanceof RunListRefusal && error.hint !== undefined) stderr(`${human(error.hint, 2000)}\n`);
    return isUsage || !usage ? 2 : 3;
  }
}
