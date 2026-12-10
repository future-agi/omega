import { noTokenReports, UNKNOWN_USAGE_COST } from "./run-trace-words.js";
import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import {
  activeProfileConnection, bearerSource, boundedJson, jsonLine, RemoteError, RemoteStatusError, request, RunListRefusal, selectPair, serverUrl, UsageError,
  type ConnectionTier, type PairSource
} from "./runs-remote.js";
import { maskProjectAuth, projectAuthHint } from "./runs-project-auth.js";

/**
 * `omega runs cost`: what the runs of a window cost, read from a Studio server with two existing routes and nothing new.
 * The run list (GET /studio/v1/runs, newest first by createdAt, with `status`, `limit` and `offset`; it has no time or
 * entry filter, so the window and `--entry` are applied here) gives each run's id, entry, status and creation time, and
 * GET /studio/v1/runs/{id}/totals gives its tokens, cost (picodollar-exact over the priced calls, null when no call was
 * priced; `cost.unpriced` lists the calls left without a price, and a run with any is "cost incomplete": its cost is a
 * lower bound) and wall time. Totals carry the models a run used but not what each model cost, so there is no `--by model`.
 *
 * Exit codes: 0 ok, 1 `--budget` was given and the spend is over it (or cannot be confirmed: a run's totals were
 * unreadable, a run in progress had no readable totals, a run made unpriced calls, the run list's total fell while it was
 * paged, or `--max-runs` left runs out) or every run's totals were refused with 403 (RUNS_REPORT_UNREADABLE, no table),
 * 2 a usage error (checked before any request), 3 the server could not be reached or answered something unreadable for the run list.
 */
export const RUNS_COST_USAGE =
  "omega runs cost [--since <30m|24h|7d|ISO>] [--until <duration|ISO>] [--by entry|day|status] [--entry <id>] [--status <s>] [--top <n>] [--budget <usd>] [--json | --csv] [--max-runs <n>] [--concurrency <n>] [--timeout <s>] [--server <url> --token-file <path> [--project-auth-file <path>]]";

export interface RunsCostIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }

const CAP = 1048576, PAGE = 1000, MAX_PAGES = 2000;
export const MAX_RUNS_DEFAULT = 5000, MAX_RUNS_MAX = 50000, CONCURRENCY_DEFAULT = 4, CONCURRENCY_MAX = 16;
const TOP_MAX = 1000;
export const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600, UNREADABLE_NAMED = 20;
const KEY_WIDTH = 160;
const PICO = 1_000_000_000_000;
export const STATUSES = ["queued", "running", "paused", "waiting", "interrupted", "succeeded", "failed", "cancelled"]; export const READ_STATUSES = [...STATUSES, "refused"]; // plus `refused`, a run a refusal stopped (Studio's run status follows the workflow run's)
/** A run in one of these has stopped: its totals are final. Any other status is "in progress". */
const FINISHED = ["succeeded", "failed", "refused", "cancelled", "interrupted"];
const GROUPINGS = ["entry", "day", "status"];
export const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?![\s\S])/;
const VALUE_OPTIONS = ["--since", "--until", "--by", "--entry", "--status", "--top", "--budget", "--max-runs", "--concurrency", "--timeout", "--server", "--token-file"];
const FLAG_OPTIONS = ["--json", "--csv"];
const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
export function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
export function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
export function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
export function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
export function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
export function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
export function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
export function date(value: unknown): value is string { return text(value) && Number.isFinite(Date.parse(value)); }
export function integerOption(value: string | undefined, flag: string, min: number, max: number, fallback: number): number {
  requireValue(value === undefined || (regExpTest(/^\d{1,7}(?![\s\S])/, value) && Number(value) >= min && Number(value) <= max),
    `${flag} must be a base-10 integer from ${min} to ${max}.`);
  return value === undefined ? fallback : Number(value);
}

/** A window edge: a duration back from now (30m, 24h, 7d) or an ISO date or timestamp (a date alone is UTC midnight). */
export function whenOf(value: string, flag: string, now: number): number {
  const duration = regExpExec(/^([1-9]\d{0,5})([mhd])(?![\s\S])/, value);
  if (duration !== null) return now - Number(duration[1]) * (UNIT_MS[duration[2]!] ?? 0);
  requireValue(regExpTest(/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?(?![\s\S])/, value),
    `${flag} needs a duration such as 30m, 24h or 7d, or an ISO date or timestamp with timezone.`);
  const time = Date.parse(value);
  const day = new Date(`${regExpReplace(value, /T[\s\S]*$/, "")}T00:00:00.000Z`);
  requireValue(Number.isFinite(time) && Number.isFinite(day.getTime()) && regExpReplace(day.toISOString(), /T[\s\S]*$/, "") === regExpReplace(value, /T[\s\S]*$/, ""),
    `${flag} needs a valid calendar date.`);
  return time;
}

/** The first `n` items, without copying the rest. */
export function first<T>(list: readonly T[], n: number): T[] {
  const out: T[] = [];
  for (const item of list) { if (out.length >= n) break; out.push(item); }
  return out;
}

/** Picodollars as an exact integer, so money adds up without float drift. */
function pico(usd: number): bigint { return BigInt(Math.round(usd * PICO)); }
function usdOf(sum: bigint): number { return Number(sum) / PICO; }
/** Picodollars as US dollars, unrounded: every non-zero digit to the picodollar, and at least cents ($0.00024, $1.50). */
export function exactMoney(sum: bigint): string {
  const sign = sum < 0n ? "-" : "", abs = sum < 0n ? -sum : sum, whole = BigInt(PICO);
  const fraction = regExpReplace((abs % whole).toString().padStart(12, "0"), /0+(?![\s\S])/, "");
  return `${sign}$${abs / whole}.${fraction.padEnd(2, "0")}`;
}

/** One entry of a run's `cost.unpriced`: calls of one model left without a price, and why (run-totals.ts). */
interface Unpriced { readonly model: string; readonly calls: number; readonly reason: string; readonly pricedNow: boolean }
function unpricedOf(value: unknown): Unpriced[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const model = field(item, "model"), calls = field(item, "calls"), reason = field(item, "reason"), pricedNow = field(item, "pricedNow");
    return typeof model === "string" && count(calls) && (reason === "no-price" || reason === "no-usage") ? [{ model, calls, reason, pricedNow: pricedNow === true }] : [];
  });
}
/** The unpriced calls of many runs, one entry per model and reason, most calls first. */
function addUnpriced(lists: ReadonlyArray<readonly Unpriced[]>): Unpriced[] {
  const merged = new Map<string, Unpriced>();
  for (const item of lists.flat()) {
    const key = `${item.reason}\u0000${item.model}`, seen = merged.get(key);
    merged.set(key, seen === undefined ? item : { ...seen, calls: seen.calls + item.calls, pricedNow: seen.pricedNow && item.pricedNow });
  }
  return [...merged.values()].sort((a, b) => b.calls - a.calls || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}
const UNPRICED_NAMED = 3, PRICE_PATH_WIDTH = 256;
/**
 * The model's segment of the price route, as sent: percent-encoded, `:` kept. A model id that cannot be encoded (a lone
 * surrogate), or that display masking or cutting would change, is shown as `{model}`, so the route never names another model.
 */
function pricePath(model: string, human: (text: string, width?: number) => string): string {
  let encoded: string;
  try { encoded = regExpReplace(encodeURIComponent(model), /%3A/g, ":"); } catch { return "{model}"; }
  return human(encoded, PRICE_PATH_WIDTH) === encoded ? encoded : "{model}";
}
/**
 * The unpriced calls as a cell says them: their count, each model and why ("model-b, no-price"), and for a model with no
 * price the route that sets one. A model priced after its calls says so: a price applies only to calls recorded after it.
 */
function unpricedText(items: readonly Unpriced[], human: (text: string, width?: number) => string): string {
  const calls = items.reduce((sum, item) => sum + item.calls, 0);
  const named = first(items, UNPRICED_NAMED).map((item) => `${human(item.model, 64)}, ${item.reason}${item.reason === "no-price" && item.pricedNow ? ", priced after these calls" : ""}`);
  const more = items.length > UNPRICED_NAMED ? `; and ${items.length - UNPRICED_NAMED} more` : "";
  const settable = items.find((item) => item.reason === "no-price" && !item.pricedNow);
  const route = settable === undefined ? "" : `; set one with PUT /studio/v1/prices/${pricePath(settable.model, human)}`;
  return `${calls} unpriced ${calls === 1 ? "call" : "calls"}: ${named.join("; ")}${more}${route}`;
}

interface CostRun {
  readonly id: string; readonly entry: string; readonly status: string; readonly day: string; readonly progress: boolean;
  /** Totals were read; false for a run in progress whose totals were not available. */
  readonly known: boolean; readonly usd: bigint | null; readonly tokensIn: number; readonly tokensOut: number; readonly wallMs: number | null;
  /** The recorded cost does not cover every call, so `usd` is only a lower bound. */
  readonly incomplete: boolean;
  /** A stopped run whose totals could not be read: counted by its listed entry, day and status, with no cost. */
  readonly unreadable: boolean;
  /** Its `cost.unpriced`: the models whose calls had no price, and why. */
  readonly unpriced: readonly Unpriced[];
  readonly unknownUsage: boolean;
}
interface Stats {
  runs: number; tokensIn: number; tokensOut: number; costUsd: number | null; p50Ms: number | null; p95Ms: number | null; inProgress: number;
  /** Runs whose recorded cost does not cover every call. */
  costIncomplete: number;
  /** Runs counted in `runs` whose totals could not be read, as `omega runs stats` counts them: their cost is unknown. */
  unreadable: number;
  /** The exact sum of `costUsd`, in picodollars, for display. */
  costPico: bigint | null;
  /** The unpriced calls of its runs, one entry per model and reason. */
  unpriced: Unpriced[];
  unknownUsage: boolean;
}

/** The cost-relevant part of StudioRunTotals (packages/studio-protocol/src/run-totals.ts), or undefined when the answer is not one. */
export function readTotals(answer: unknown, id: string): { usd: bigint | null; tokensIn: number; tokensOut: number; wallMs: number; incomplete: boolean; unpriced: Unpriced[]; unknownUsage: boolean } | undefined {
  if (!(boundedJson(answer) && object(answer) && field(answer, "runId") === id)) return undefined;
  const tokens = field(answer, "tokens"), cost = field(answer, "cost"), usd = field(cost, "usd"), unpriced = field(cost, "unpriced"), wall = field(answer, "wallMs");
  const input = field(tokens, "input"), output = field(tokens, "output"), reasoning = field(tokens, "reasoning");
  if (!(count(input) && count(output) && count(reasoning) && finite(wall) && (usd === null || finite(usd)) && Array.isArray(unpriced))) return undefined;
  // Thinking tokens are generated and billed at the output rate, so they count as output here. `usd` covers the priced
  // calls only; any unpriced call (no price, or no token counts) makes the run's cost a lower bound. A run that made no
  // call has usd null and nothing unpriced: it cost nothing.
  const modelCalls = field(answer, "modelCalls");
  const pricedCalls = field(cost, "pricedCalls");
  const unknownUsage = noTokenReports(modelCalls, tokens);
  // Missing counts change the display, but all calls can have a recorded cost, e.g. models with no provider bill.
  const fullyPriced = usd !== null && count(pricedCalls) && pricedCalls === modelCalls;
  return { usd: usd === null ? null : pico(usd), tokensIn: input, tokensOut: output + reasoning,
    wallMs: wall, incomplete: unpriced.length > 0 || (unknownUsage && !fullyPriced), unpriced: unpricedOf(unpriced), unknownUsage };
}

/** Nearest-rank percentile of an ascending list. */
export function percentile(sorted: readonly number[], fraction: number): number | null {
  return sorted.length === 0 ? null : sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? null;
}
function statsOf(runs: readonly CostRun[]): Stats {
  let tokensIn = 0, tokensOut = 0, sum: bigint | null = null, inProgress = 0, costIncomplete = 0, unreadable = 0, unknownUsage = false;
  const durations: number[] = [];
  for (const run of runs) {
    tokensIn += run.tokensIn; tokensOut += run.tokensOut;
    if (run.unreadable) unreadable += 1;
    if (run.usd !== null && !run.unknownUsage) sum = (sum ?? 0n) + run.usd;
    if (run.incomplete) costIncomplete += 1;
    if (run.unknownUsage) unknownUsage = true;
    if (run.progress) inProgress += 1;
    else if (run.wallMs !== null) durations.push(run.wallMs);
  }
  durations.sort((a, b) => a - b);
  return { runs: runs.length, tokensIn, tokensOut, costUsd: sum === null ? null : usdOf(sum), p50Ms: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95), inProgress,
    costIncomplete, unreadable, costPico: sum, unpriced: addUnpriced(runs.map((run) => run.unpriced)), unknownUsage };
}

export function money(value: number | null): string { return value === null ? "n/a" : `$${value.toFixed(4)}`; }
/**
 * A cost cell, unrounded: `unknown` when a run in it could not be read and nothing in it has a cost, `n/a` when no call
 * was priced, and a lower bound (≥) when some runs could not be read or some calls had no price. Unpriced calls are
 * named after it: "(2 unpriced calls: model-b, no-price; set one with PUT /studio/v1/prices/model-b)".
 */
function costCell(value: bigint | null, incomplete: boolean, unreadable: number, unpriced: readonly Unpriced[], human: (text: string, width?: number) => string): string {
  const amount = value === null ? undefined : exactMoney(value);
  const detail = incomplete ? ` (${unpriced.length === 0 ? "unpriced calls" : unpricedText(unpriced, human)})` : "";
  if (unreadable > 0) return `${amount === undefined ? "unknown" : `≥ ${amount}`}${detail}`;
  if (incomplete) return `${amount === undefined ? "n/a" : `≥ ${amount}`}${detail}`;
  return amount ?? "n/a";
}
/** A runs cell: the count, and how many of them could not be read, as `1 (1 unreadable)`. */
function runsCell(stats: Stats): string { return stats.unreadable > 0 ? `${stats.runs} (${stats.unreadable} unreadable)` : String(stats.runs); }
export function duration(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}
/**
 * One CSV field: RFC 4180 quoting, and a leading = + - @ (or tab or return), also after leading white space, made inert so
 * a spreadsheet reads it as text. It takes the value as printed (after `human()` turned a tab into a space), so the guard
 * sees the first characters the spreadsheet will.
 */
export function csvField(value: string): string {
  const guarded = regExpTest(/^(?:\s*[=+\-@]|[\t\r])/, value) ? `'${value}` : value;
  return regExpTest(/[",\r\n]/, guarded) ? `"${regExpReplace(guarded, /"/g, "\"\"")}"` : guarded;
}
export function table(rows: readonly (readonly string[])[], numeric: readonly boolean[]): string {
  const widths = rows[0]!.map((_cell, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => numeric[column] === true ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}

/** What a runs command prints: server values made safe for display, and output that never holds the bearer or exceeds 1 MiB. */
export function createRunsOutput(io: RunsCostIo, noun: string) {
  const stdout = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((chunk: string) => void process.stdout.write(chunk));
  const stderr = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((chunk: string) => void process.stderr.write(chunk));
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  /** A server value for any output: redacted, masked, stripped of control characters and cut. */
  const human = (s: string, width = KEY_WIDTH) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError(`${noun} output withheld: it would contain the bearer token.`);
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError(`${noun} output exceeds 1 MiB; nothing was printed.`);
    stdout(out);
  };
  const arm = (token: string): void => {
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
  };
  return { stderr, redact, human, emit, arm };
}

/** Parses `args` into options: flags once, values once, and the `repeatable` value option any number of times (returned apart). */
export function parseRunsOptions(args: readonly string[], name: string, valueOptions: readonly string[], flagOptions: readonly string[], repeatable: string,
  human: (text: string) => string): { options: Map<string, string>; repeated: string[] } {
  const options = new Map<string, string>(), repeated: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    requireValue(arg.startsWith("-"), `omega runs ${name} takes no argument ${human(arg)}.`);
    requireValue(flagOptions.includes(arg) || valueOptions.includes(arg), `Unknown option ${human(arg)} for omega runs ${name}.`);
    if (flagOptions.includes(arg)) { requireValue(!options.has(arg), `${arg} must not be repeated.`); options.set(arg, "true"); continue; }
    const value = args[++i];
    requireValue(value !== undefined && value.length > 0 && !(value.startsWith("--") && (valueOptions.includes(value) || flagOptions.includes(value))), `Missing value for ${arg}.`);
    if (arg === repeatable) { repeated.push(value); continue; }
    requireValue(!options.has(arg), `${arg} must not be repeated.`);
    options.set(arg, value);
  }
  return { options, repeated };
}

/**
 * One matched Studio connection: the server's base URL without a trailing /studio/v1, and its validated bearer. `source`,
 * `server` (as given) and `tokenFile` say where it came from, for a next-step hint over the same connection.
 */
export interface RunsConnection {
  readonly url: URL; readonly token: string; readonly path: string;
  readonly source: PairSource; readonly server: string; readonly tokenFile: string;
}

/** The connection of `--server` and `--token-file`, else OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, else the active profile (sources never mix). */
export async function connectRuns(options: ReadonlyMap<string, string>, arm: (token: string) => void): Promise<RunsConnection> {
  const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
  const flagged = options.has("--server") || options.has("--token-file");
  const flagTier: ConnectionTier = { source: "flags", server: options.get("--server"), file: options.get("--token-file") };
  const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
  let tiers: ConnectionTier[] = flagged ? [flagTier] : [envTier], profileHomes: Awaited<ReturnType<typeof activeProfileConnection>>["profileHomes"] = [];
  if (!flagged && envServer === undefined) {
    const profile = activeProfileConnection(envFile === undefined);
    profileHomes = profile.profileHomes;
    const connection = profile.connection;
    tiers = [envTier, { source: "profile", server: connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined,
      file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined }];
  }
  const { raw, tokenFile, source } = selectPair(tiers, false, "a run");
  const url = serverUrl(raw);
  let token: string;
  try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
  catch (error) {
    if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
    if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
    throw error;
  }
  requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
  arm(token);
  return { url, token, path: regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1$/, ""), source, server: raw, tokenFile };
}

export interface ListedRun { readonly id: string; readonly entry: string | null; readonly status: string; readonly createdAt: string }
export interface WindowQuery { readonly serverStatus: string | undefined; readonly entry: string | undefined; readonly sinceMs: number; readonly until: number; readonly maxRuns: number; readonly timeoutMs: number }
export interface WindowRead {
  readonly selected: ListedRun[]; readonly truncated: boolean; readonly ordered: boolean;
  /** The first fall of the list's `total` while it was paged: a run left the list, so one may never have been read. */
  readonly shrank: { from: number; to: number } | undefined;
}

function validListRow(value: unknown): value is Record<string, unknown> {
  const entry = field(value, "entryId");
  return text(field(value, "id")) && READ_STATUSES.includes(field(value, "status") as string) && date(field(value, "createdAt")) && (entry === null || typeof entry === "string");
}

/** The window's runs, newest first, from the run list: stop at the first row older than the window. */
export async function readWindow(connection: RunsConnection, query: WindowQuery): Promise<WindowRead> {
  const { url, token, path } = connection, { serverStatus, entry, sinceMs, until, maxRuns, timeoutMs } = query;
  const selected: ListedRun[] = [], seenIds = new Set<string>();
  let offset = 0, truncated = false, finished = false, ordered = true, previous: number | undefined;
  // The largest `total` a page reported, and the first fall below it: a run left the list (deleted, or out of the
  // --status filter) while it was paged by offset, so later rows moved up and one may never have been read.
  let mostTotal: number | undefined, shrank: { from: number; to: number } | undefined;
  for (let pages = 0; !finished; pages++) {
    if (pages >= MAX_PAGES) throw new RemoteError("The server's run list did not end.");
    const pageUrl = new URL(url);
    pageUrl.pathname = `${path}/studio/v1/runs`;
    if (serverStatus !== undefined) pageUrl.searchParams.set("status", serverStatus);
    pageUrl.searchParams.set("limit", String(PAGE)); pageUrl.searchParams.set("offset", String(offset));
    const answer = await request(pageUrl, token, { noun: "Run list", timeoutMs, errorCode: true });
    const rows = field(answer, "runs"), next = field(answer, "nextOffset"), total = field(answer, "total");
    if (!(boundedJson(answer) && Array.isArray(rows) && rows.length <= PAGE && rows.every(validListRow) && count(total) && (next === null || count(next)))) throw new RemoteError("Invalid run list response.");
    if (mostTotal !== undefined && total < mostTotal && shrank === undefined) shrank = { from: mostTotal, to: total };
    mostTotal = Math.max(mostTotal ?? 0, total);
    for (const item of rows) {
      const created = Date.parse(field(item, "createdAt") as string);
      if (previous !== undefined && created > previous) ordered = false;
      previous = created;
      if (created < sinceMs) { if (ordered) { finished = true; break; } continue; }
      const entryId = field(item, "entryId") as string | null;
      // Offset paging over a live list: a run created between two reads moves later rows down, so a row can come twice.
      if (created >= until || (entry !== undefined && entryId !== entry) || seenIds.has(field(item, "id") as string)) continue;
      seenIds.add(field(item, "id") as string);
      if (selected.length >= maxRuns) { truncated = true; finished = true; break; }
      selected.push({ id: field(item, "id") as string, entry: entryId, status: field(item, "status") as string, createdAt: field(item, "createdAt") as string });
    }
    if (finished) break;
    if (next === null) break;
    if (next <= offset) throw new RemoteError("Invalid run list response: the next offset did not advance.");
    offset = next;
  }
  return { selected, truncated, ordered, shrank };
}

/** An id that is a dot segment, or holds a slash, would address another path once the URL is built: never asked for. */
export function addressable(id: string): boolean { return !(id === "." || id === ".." || id.includes("/")); }

/** A refused totals read: the HTTP status, and the server's `details.decision` and message when it sent them. */
export interface TotalsRefusal { readonly status: number; readonly decision: string | undefined; readonly reason: string | undefined }

/**
 * One run's totals answer, or undefined when it cannot be read. A 4xx answer is passed to `onRefusal` first, with the
 * server's decision and reason (the project credential masked), so a command can say why the run was not read.
 */
export async function readTotalsAnswer(connection: RunsConnection, id: string, timeoutMs: number, onRefusal?: (refusal: TotalsRefusal) => void): Promise<unknown> {
  try {
    const totalsUrl = new URL(connection.url);
    totalsUrl.pathname = `${connection.path}/studio/v1/runs/${encodeURIComponent(id)}/totals`;
    return await request(totalsUrl, connection.token, { noun: "Run totals", timeoutMs, errorMessage: true });
  } catch (error) {
    if (error instanceof RemoteStatusError && error.status >= 400 && error.status < 500) onRefusal?.({ status: error.status, decision: error.decision, reason: error.serverMessage });
    return undefined;
  }
}

/** A refusal as shown in a line: `HTTP 403, decision runs:read: "<reason>"`, the reason redacted, masked and cut by `human`. */
export function refusalText(refusal: TotalsRefusal, human: (text: string, width?: number) => string): string {
  // Control characters become spaces before the project credential is masked, so a spelling the server changed that way
  // is masked too; `human` then masks the bearer and cuts.
  const shown = (text: string, width: number) => human(maskProjectAuth(printable(text)), width);
  const reason = refusal.reason === undefined || refusal.reason === "" ? "" : `: "${shown(refusal.reason, 300)}"`;
  return `HTTP ${refusal.status}${refusal.decision === undefined ? "" : `, decision ${shown(refusal.decision, 64)}`}${reason}`;
}

/** The most distinct refusals named, each on its own line; runs past them are named on one line with no reason. */
const CAUSES_NAMED = 5;
/** Runs grouped by why their totals were not read, in first-seen order: one group per refusal, then the runs with none. */
export function byCause(runs: ReadonlyArray<{ readonly id: string; readonly cause: string | undefined }>): Array<{ cause: string | undefined; ids: string[] }> {
  const groups = new Map<string, string[]>(), rest: string[] = [];
  // A 403 (a policy refusal) is named first, so other errors cannot crowd it out of the named lines.
  const refusedFirst = [...runs.filter((run) => run.cause?.startsWith("HTTP 403") === true), ...runs.filter((run) => run.cause?.startsWith("HTTP 403") !== true)];
  for (const run of refusedFirst) {
    const ids = run.cause === undefined ? undefined : groups.get(run.cause);
    if (ids !== undefined) ids.push(run.id);
    else if (run.cause !== undefined && groups.size < CAUSES_NAMED) groups.set(run.cause, [run.id]);
    else rest.push(run.id);
  }
  return [...[...groups].map(([cause, ids]) => ({ cause, ids })), ...(rest.length === 0 ? [] : [{ cause: undefined, ids: rest }])];
}

/** The line after the unreadable runs when the server refused some with 403: what they need, and how to see the same answer. */
export const REFUSED_RUNS_HINT = "Refused runs need runs:read for this caller; GET /studio/v1/runs/<runId>/totals as the same caller gives the same 403.";

/**
 * What `omega runs stats` and `omega runs cost` print in place of their table when the server refused the totals of every
 * run in the window with 403: the report holds no data, so it is a refusal (exit 1), not a table of zeros.
 */
export interface RunsReportRefusal { readonly code: "RUNS_REPORT_UNREADABLE"; readonly cause: string; readonly next: string }
export function runsReportRefusal(action: "stats" | "cost", refused: number): RunsReportRefusal {
  return {
    code: "RUNS_REPORT_UNREADABLE",
    cause: `This caller lacks runs:read, so ${refused === 1 ? "the 1 run in the window could not be read" : `none of the ${refused} runs in the window could be read`}.`,
    next: `Allow runs:read for this caller in the project's auth policy, then run omega runs ${action} again.`
  };
}
/** The refusal as stderr shows it: the cause, then `Next: <next>`. */
export function runsReportRefusalText(refusal: RunsReportRefusal): string { return `${refusal.cause}\nNext: ${refusal.next}\n`; }

/** Runs `work(index)` for 0..count-1, at most `concurrency` at a time. */
export async function pooled(count: number, concurrency: number, work: (index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= count) return;
      await work(index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, count)) }, () => worker()));
}

/** The day (UTC date) of an ISO timestamp. */
export function dayOf(iso: string): string { return regExpReplace(new Date(Date.parse(iso)).toISOString(), /T[\s\S]*$/, ""); }

export async function runsCostCommand(args: readonly string[], io: RunsCostIo = {}): Promise<number> {
  const { stderr, redact, human, emit, arm } = createRunsOutput(io, "Cost");
  let usage = false;
  try {
    const { options, repeated: groupings } = parseRunsOptions(args, "cost", VALUE_OPTIONS, FLAG_OPTIONS, "--by", human);
    requireValue(!(options.has("--json") && options.has("--csv")), "Choose one: --json or --csv.");
    requireValue(groupings.length <= 2 && new Set(groupings).size === groupings.length, "--by may be given at most twice, with two different groupings.");
    for (const by of groupings) {
      requireValue(by !== "model", "--by model is not available: Studio's run totals name the models a run used but not what each one cost. Use entry, day or status.");
      requireValue(GROUPINGS.includes(by), "--by must be entry, day or status.");
    }
    const by = groupings.length === 0 ? ["entry"] : groupings;
    const entry = options.get("--entry"), status = options.get("--status");
    requireValue(entry === undefined || regExpTest(ENTRY_ID, entry), "--entry must be an entry id: a letter or digit, then up to 63 letters, digits, '_', '.' or '-'.");
    requireValue(status === undefined || STATUSES.includes(status) || status === "waiting_for_input", `--status must be one of ${STATUSES.join(", ")}.`);
    const serverStatus = status === "waiting_for_input" ? "waiting" : status;
    const top = options.has("--top") ? integerOption(options.get("--top"), "--top", 1, TOP_MAX, 0) : undefined;
    const budgetText = options.get("--budget");
    requireValue(budgetText === undefined || regExpTest(/^\d{1,9}(?:\.\d{1,12})?(?![\s\S])/, budgetText), "--budget must be a non-negative amount in USD, such as 25 or 12.50.");
    const budget = budgetText === undefined ? undefined : pico(Number(budgetText));
    const maxRuns = integerOption(options.get("--max-runs"), "--max-runs", 1, MAX_RUNS_MAX, MAX_RUNS_DEFAULT);
    const concurrency = integerOption(options.get("--concurrency"), "--concurrency", 1, CONCURRENCY_MAX, CONCURRENCY_DEFAULT);
    const timeoutMs = integerOption(options.get("--timeout"), "--timeout", 1, TIMEOUT_MAX, TIMEOUT_DEFAULT) * 1000;
    const now = Date.now();
    const sinceMs = whenOf(options.get("--since") ?? "24h", "--since", now);
    const until = options.has("--until") ? whenOf(options.get("--until")!, "--until", now) : now;
    requireValue(sinceMs < until, "--since must be before --until.");
    const window = { since: new Date(sinceMs).toISOString(), until: new Date(until).toISOString() };

    const connection = await connectRuns(options, arm);
    usage = true; // Everything past here is about the server: a failure is exit 3.
    // 1. The window's runs, newest first, from the run list.
    // A refused run list is not an empty window: it says so, with the status, the server's own reason and, for a 401, what to send.
    const { selected, truncated, ordered, shrank } = await readWindow(connection, { serverStatus, entry, sinceMs, until, maxRuns, timeoutMs }).catch((error: unknown) => {
      if (!(error instanceof RemoteStatusError && (error.status === 401 || error.status === 403))) throw error;
      throw new RunListRefusal(error.status, error.serverMessage, error.status === 401 ? projectAuthHint(connection.source, error.code) : undefined);
    });

    // 2. Each run's totals, a bounded number at a time. A finished run whose totals cannot be read is counted, as
    // `omega runs stats` counts it (in RUNS, marked unreadable, with an unknown cost), and named with the server's refusal.
    const results: Array<CostRun | undefined> = new Array<CostRun | undefined>(selected.length).fill(undefined);
    const unreadableRuns: Array<{ id: string; cause: string | undefined } | undefined> = new Array<{ id: string; cause: string | undefined } | undefined>(selected.length).fill(undefined);
    const noTotals: Array<{ id: string; cause: string | undefined }> = [];
    let refused403 = false, refusedCount = 0;
    await pooled(selected.length, concurrency, async (index) => {
      const run = selected[index]!, progress = !FINISHED.includes(run.status);
      let totals: ReturnType<typeof readTotals>, refusal: TotalsRefusal | undefined;
      // An id that cannot be addressed is not asked for. A totals answer that cannot be converted (a usd too large for
      // picodollars) makes that run unreadable, not the command.
      if (addressable(run.id)) {
        try { totals = readTotals(await readTotalsAnswer(connection, run.id, timeoutMs, (given) => { refusal = given; }), run.id); } catch { totals = undefined; }
      }
      const gone = totals === undefined && !progress;
      if (totals === undefined && refusal?.status === 403) { refused403 = true; refusedCount += 1; }
      if (gone) unreadableRuns[index] = { id: human(run.id), cause: refusal === undefined ? undefined : refusalText(refusal, human) };
      // A run still going is not "unreadable", but its spend so far is unknown: named, and it stops a budget from being confirmed.
      else if (totals === undefined) noTotals.push({ id: human(run.id), cause: refusal === undefined ? undefined : refusalText(refusal, human) });
      results[index] = { id: human(run.id), entry: run.entry === null ? "(none)" : human(run.entry), status: human(run.status), day: dayOf(run.createdAt), progress,
        known: totals !== undefined, usd: totals?.usd ?? null, tokensIn: totals?.tokensIn ?? 0, tokensOut: totals?.tokensOut ?? 0, wallMs: totals?.wallMs ?? null,
        incomplete: totals?.incomplete ?? false, unreadable: gone, unpriced: totals?.unpriced ?? [], unknownUsage: totals?.unknownUsage ?? false };
    });
    const runs = results.filter((run): run is CostRun => run !== undefined);
    const named = unreadableRuns.filter((run): run is { id: string; cause: string | undefined } => run !== undefined), unreadable = named.map((run) => run.id);
    // Every run of the window refused with 403: no data to print, so a refusal takes the table's place.
    const reportRefusal = runs.length > 0 && refusedCount === runs.length ? runsReportRefusal("cost", refusedCount) : undefined;

    // 3. Group, total and print.
    const keyOf = (run: CostRun): string => by.map((name) => name === "entry" ? run.entry : name === "day" ? run.day : run.status).join(" / ");
    const grouped = new Map<string, CostRun[]>();
    for (const run of runs) {
      const key = keyOf(run), members = grouped.get(key);
      if (members === undefined) grouped.set(key, [run]); else members.push(run);
    }
    const groups = [...grouped].map(([key, members]) => ({ key, ...statsOf(members) }))
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const total = statsOf(runs);
    const costed = runs.filter((run) => run.usd !== null && !run.unknownUsage).sort((a, b) => (a.usd! < b.usd! ? 1 : a.usd! > b.usd! ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const picked = top === undefined ? undefined : first(costed, top);
    const topRuns = picked?.map((run) => ({ id: run.id, entry: run.entry, status: run.status, costUsd: usdOf(run.usd!),
      tokensIn: run.tokensIn, tokensOut: run.tokensOut, durationMs: run.wallMs }));
    const toJson = (stats: Stats & { key?: string }) => ({ ...(stats.key === undefined ? {} : { key: stats.key }), runs: stats.runs, unreadable: stats.unreadable, tokensIn: stats.tokensIn,
      tokensOut: stats.tokensOut, costUsd: stats.costUsd, costIncomplete: stats.costIncomplete, p50Ms: stats.p50Ms, p95Ms: stats.p95Ms });
    const truncatedNote = `Truncated: only the newest ${selected.length} runs of the window were read (--max-runs ${maxRuns}); older runs are not in these totals.`;
    const notes: string[] = [];
    if (!ordered) notes.push("The server's run list was not newest-first, so every page was read.");
    // With --budget the gate line below says it; without, a note.
    if (shrank !== undefined && budget === undefined) notes.push(`The run list's total fell from ${shrank.from} to ${shrank.to} while it was read, so runs may be missing from these totals.`);
    if (options.has("--json")) {
      emit(jsonLine({ window, groups: groups.map(toJson), total: { ...toJson(total), inProgress: total.inProgress }, ...(topRuns === undefined ? {} : { top: topRuns }), truncated,
        unreadable: unreadable.length, incomplete: total.costIncomplete, unconfirmed: shrank !== undefined, ...(refusedCount > 0 ? { refused: refusedCount } : {}),
        ...(reportRefusal ?? {}) }, connection.token, redact));
      if (truncated) notes.push(truncatedNote);
    } else if (reportRefusal !== undefined) {
      // No table and no CSV rows: the refusal below says why.
      if (truncated) notes.push(truncatedNote);
    } else if (options.has("--csv")) {
      const lines = ["group,runs,tokens_in,tokens_out,cost_usd,p50_ms,p95_ms", ...groups.map((g) => [csvField(g.key), g.runs, g.tokensIn, g.tokensOut, g.costUsd ?? "", g.p50Ms ?? "", g.p95Ms ?? ""].join(","))];
      emit(`${lines.join("\r\n")}\r\n`);
      if (truncated) notes.push(truncatedNote);
    } else {
      const cells = (label: string, s: Stats) => [label, runsCell(s), String(s.tokensIn), String(s.tokensOut), s.costPico === null && s.unknownUsage ? UNKNOWN_USAGE_COST : costCell(s.costPico, s.costIncomplete > 0, s.unreadable, s.unpriced, human), duration(s.p50Ms), duration(s.p95Ms)];
      let out = `Run cost for ${window.since} to ${window.until}, by ${by.join(" and ")}\n`;
      out += `${table([["GROUP", "RUNS", "TOKENS IN", "TOKENS OUT", "COST USD", "P50", "P95"], ...groups.map((g) => cells(g.key, g)), cells("TOTAL", total)],
        [false, true, true, true, true, true, true])}\n`;
      if (total.inProgress > 0) out += `${total.inProgress} runs still in progress; their cost so far is included and they are left out of p50 and p95.\n`;
      if (truncated) out += `${truncatedNote}\n`;
      if (picked !== undefined) {
        out += picked.length === 0 ? "No run in the window has a cost.\n" : `\nMost expensive runs:\n${table([["RUN", "ENTRY", "STATUS", "COST USD", "TOKENS IN", "TOKENS OUT", "DURATION"],
          ...picked.map((run) => [run.id, run.entry, run.status, costCell(run.usd, run.incomplete, 0, run.unpriced, human), String(run.tokensIn), String(run.tokensOut), duration(run.wallMs)])],
        [false, false, false, true, true, true, true])}\n`;
      }
      emit(out);
    }
    for (const note of notes) stderr(`${note}\n`);
    // One line per refusal the server gave (status, decision and reason), then the runs with no refusal to name.
    for (const { cause, ids } of byCause(named)) {
      const shown = first(ids, UNREADABLE_NAMED);
      stderr(`${ids.length} ${ids.length === 1 ? "run" : "runs"} could not be read${cause === undefined ? "" : ` (${cause})`}: ${shown.join(", ")}${ids.length > shown.length ? `, and ${ids.length - shown.length} more` : ""}.\n`);
    }
    for (const { cause, ids } of byCause(noTotals)) {
      const shown = first(ids, UNREADABLE_NAMED);
      stderr(`${ids.length} ${ids.length === 1 ? "run" : "runs"} still in progress had no readable totals${cause === undefined ? "" : ` (${cause})`}, so their cost so far is not included: ${shown.join(", ")}${ids.length > shown.length ? `, and ${ids.length - shown.length} more` : ""}.\n`);
    }
    if (refused403) stderr(`${REFUSED_RUNS_HINT}\n`);
    // The refusal is the last stderr lines, after any budget line, and makes the exit 1.
    const finish = (failed: boolean): number => {
      if (reportRefusal !== undefined) stderr(runsReportRefusalText(reportRefusal));
      return failed || reportRefusal !== undefined ? 1 : 0;
    };
    if (budget === undefined) return finish(false);
    const spent = runs.reduce((sum, run) => sum + (run.usd ?? 0n), 0n);
    let failed = false;
    if (spent > budget) {
      stderr(`Spend ${exactMoney(spent)} over the budget ${exactMoney(budget)} for ${window.since} to ${window.until}.\n`); failed = true;
    }
    if (unreadable.length + noTotals.length > 0) { stderr(`Cost of ${unreadable.length + noTotals.length} runs could not be read; the budget cannot be confirmed.\n`); failed = true; }
    // usd covers the priced calls only: a run with unpriced calls may have cost more than the spend counted here.
    if (total.costIncomplete > 0) {
      stderr(`Cost of ${total.costIncomplete} runs is incomplete (unpriced model calls); the budget cannot be confirmed.\n`); failed = true;
    }
    if (shrank !== undefined) { stderr("Runs left the run list while it was read, so some may have been skipped; the budget cannot be confirmed.\n"); failed = true; }
    if (truncated && !failed) { stderr(`The window holds more runs than --max-runs ${maxRuns}; the budget cannot be confirmed.\n`); failed = true; }
    return finish(failed);
  } catch (error) {
    const isUsage = error instanceof UsageError;
    const message = isUsage || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    stderr(`error: ${human(message, 2000)}\n`);
    if (error instanceof RunListRefusal && error.hint !== undefined) stderr(`${human(error.hint, 2000)}\n`);
    return isUsage || !usage ? 2 : 3;
  }
}
