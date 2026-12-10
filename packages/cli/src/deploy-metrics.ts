import {
  DEPLOYMENT_STATUSES, DeploymentClientError, LOCAL_METRIC_NAMES, type DeploymentControlPlane, type DeploymentStatus, type DeploymentSummary
} from "@omega/agent-server";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { createDeployOutputRedactor, PROFILE_REGISTRY_NOTE, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField, regExpTest } from "./own-fields.js";

const NAMES = ["cpu_usage", "memory_usage", "replica_count", "in_flight"];
const UNITS = ["cores", "bytes", "count", "count"];
function timestamp(value: unknown): number {
  if (typeof value !== "string" || !regExpTest(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i, value)) return NaN;
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month < 1 || month > 12 || day < 1 || day > days[month - 1]! ? NaN : Date.parse(value);
}
/** The metric names `--metrics` accepts with --local-docker: the control plane's, then what a local container adds. */
export const LOCAL_NAMES: readonly string[] = LOCAL_METRIC_NAMES;
/**
 * `--start`/`--end` as the query sends them. The control plane's route takes a window of up to 7 days (hourly points past
 * 24 h); a local deployment's saved history (`--local-docker`, "local") keeps its 24 h window.
 */
export function metricsQuery(
  parsed: DeployArgs, names: readonly string[] = NAMES, target: "control-plane" | "local" = "control-plane"
): Partial<Record<"start" | "end" | "metrics", string>> {
  const query: Partial<Record<"start" | "end" | "metrics", string>> = {};
  for (const key of ["start", "end", "metrics"] as const) {
    const value = ownField(parsed, key);
    if (value === undefined) continue;
    if (key === "metrics" ? value.split(",").some((name) => !names.includes(name)) : !Number.isFinite(timestamp(value))) {
      throw new Error(key === "metrics" ? `--metrics must be a CSV of ${names.join(",")}.` : `--${key} must be an RFC3339 timestamp.`);
    }
    Object.defineProperty(query, key, { value, enumerable: true });
  }
  const start = ownField(query, "start"), end = ownField(query, "end");
  if (start !== undefined && end !== undefined) {
    const window = timestamp(end) - timestamp(start), local = target === "local";
    if (window <= 0 || window > (local ? 86_400_000 : 604_800_000)) throw new Error(`--end must be after --start, with a window of at most ${local ? "24 h" : "7 days"}.`);
  }
  return query;
}
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}
function element(values: readonly unknown[], index: number): unknown {
  return Object.hasOwn(values, index) ? ownField(values, index) : undefined;
}
export function format(value: number | undefined, unit: string): string {
  if (value === undefined) return "-";
  return unit === "cores" ? `${value.toFixed(2)} cores` : unit === "bytes"
    ? value >= 1073741824 ? `${(value / 1073741824).toFixed(2)} GiB` : `${(value / 1048576).toFixed(2)} MiB` : value.toFixed(0);
}
/** fi-deployment M2's optional top-level `requests` summary: one table line when it is usable, nothing when it is absent or malformed. */
type RequestsSummary = { available: false } | { calls: number; errorRate?: number; p95Ms?: number };
/** The validated projection of the optional `requests` summary; undefined when absent or unusable. */
function requestsSummary(result: unknown): RequestsSummary | undefined {
  const requests = field(result, "requests");
  if (requests === undefined) return undefined;
  if (field(requests, "available") === false) return { available: false };
  const number = (key: string): number | undefined => { const value = field(requests, key); return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined; };
  const calls = number("calls"), errorRate = number("errorRate"), p95Ms = number("p95Ms");
  if (calls === undefined) return undefined;
  return { calls, ...(errorRate === undefined ? {} : { errorRate }), ...(p95Ms === undefined ? {} : { p95Ms }) };
}
function requestLine(summary: RequestsSummary | undefined): string[] {
  if (summary === undefined) return [];
  if (Object.hasOwn(summary, "available")) return ["Requests: not available on this control plane."];
  const { calls, errorRate, p95Ms } = summary as { calls: number; errorRate?: number; p95Ms?: number };
  return [`Requests: ${calls.toFixed(0)} calls${errorRate === undefined ? "" : `, ${(errorRate * 100).toFixed(1)}% errors`}${p95Ms === undefined ? "" : `, p95 ${p95Ms.toFixed(0)} ms`}.`];
}
function metricsOutput(result: unknown, id: string, name: string) {
  const invalid = () => new Error("The control plane returned an invalid metrics response.");
  const series = field(result, "series"), step = field(result, "step"), start = field(result, "start"), end = field(result, "end");
  // `step` is 30 (resource samples), or 3600 (hourly peaks) for a window over 24 h.
  if (field(result, "deploymentId") !== id || (step !== 30 && step !== 3600) || !Array.isArray(series)) throw invalid();
  if (typeof start !== "string" || typeof end !== "string" || !Number.isFinite(timestamp(start)) || !Number.isFinite(timestamp(end))) throw invalid();
  const seen = new Set<string>();
  const validated: { metric: string; unit: string; points: [string, number][] }[] = [];
  const lines = ["metric          unit   points  latest  min  max"];
  for (let i = 0; i < series.length; i++) {
    const item = element(series, i);
    const metric = field(item, "metric"), unit = field(item, "unit"), points = field(item, "points");
    if (typeof metric !== "string" || !NAMES.includes(metric) || unit !== UNITS[NAMES.indexOf(metric)] || typeof unit !== "string" || !Array.isArray(points) || seen.has(metric)) throw invalid();
    seen.add(metric);
    const samples: [string, number][] = [];
    let latest: number | undefined, min: number | undefined, max: number | undefined, latestAt = -Infinity;
    for (let j = 0; j < points.length; j++) {
      const point = element(points, j);
      if (!Array.isArray(point) || point.length !== 2) throw invalid();
      const time = element(point, 0), value = element(point, 1), at = timestamp(time);
      if (typeof time !== "string" || !Number.isFinite(at) || typeof value !== "number" || !Number.isFinite(value) || value < 0 || (unit === "count" && !Number.isSafeInteger(value))) throw invalid();
      samples.push([time, value]);
      min = min === undefined ? value : Math.min(min, value); max = max === undefined ? value : Math.max(max, value);
      if (at >= latestAt) { latest = value; latestAt = at; }
    }
    validated.push({ metric, unit, points: samples });
    lines.push(`${metric.padEnd(14)}  ${unit.padEnd(5)}  ${points.length}  ${format(latest, unit)}  ${format(min, unit)}  ${format(max, unit)}`);
  }
  const requests = requestsSummary(result);
  // EE control planes may report the sampler's configured interval: an integer from 10 to 300 s. `step` stays nominal (30, or 3600 past 24 h).
  const reported = field(result, "sampleIntervalSeconds");
  const sampleIntervalSeconds = typeof reported === "number" && Number.isInteger(reported) && reported >= 10 && reported <= 300 ? reported : undefined;
  lines.push(`Samples are every ${sampleIntervalSeconds ?? 30} s; a control-plane restart can lose samples (current control planes save the last 24 hours every 5 minutes).`);
  if (step === 3600) lines.push("Points are hourly peaks (step 3600 s) because the window is over 24 h; the control plane keeps hourly peaks for up to 7 days.");
  lines.push(...requestLine(requests));
  // --json keeps the documented fields (deployment {id, name}, window, step, series, requests, sampleIntervalSeconds), each validated.
  return { value: { deployment: { id, name }, start, end, step, series: validated, ...(requests === undefined ? {} : { requests }),
    ...(sampleIntervalSeconds === undefined ? {} : { sampleIntervalSeconds }) }, lines,
  empty: validated.every((item) => item.points.length === 0), interval: sampleIntervalSeconds ?? 30, start, end };
}

/** The deployment's state as the metrics command reports it; `reason` is the control plane's message, when it gave one. */
interface DeploymentState { state: DeploymentStatus; revision: number; liveRevision: number | null; reason?: string }
const STATES: readonly string[] = DEPLOYMENT_STATUSES;
function revisionNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}
/**
 * The state the metrics answer echoes, when it echoes a usable one: `deploymentStatus`, one of the statuses
 * GET /workspace/deployments/{id} returns, and `liveRevision`, a number or null for none. Both must be present and well
 * formed; anything else is ignored, never an error. The echo carries no revision or reason: those come from the list
 * entry already read, its message only while it describes the same state.
 * TODO(fidep #13155): `deploymentStatus` and `liveRevision` are PROVISIONAL names; rename here if fi-deployment changes them.
 */
function echoedState(result: unknown, listed: DeploymentState): DeploymentState | undefined {
  const state = field(result, "deploymentStatus"), live = field(result, "liveRevision");
  if (typeof state !== "string" || !STATES.includes(state)) return undefined;
  if (live !== null && revisionNumber(live) === undefined) return undefined;
  const reason = state === listed.state ? listed.reason : undefined;
  return { state: state as DeploymentStatus, revision: listed.revision, liveRevision: revisionNumber(live) ?? null, ...(reason === undefined ? {} : { reason }) };
}
/** A deployment view's state, its message as the reason: the list entry, or the detail one status request reads. */
function listedState(found: DeploymentSummary): DeploymentState {
  const message = found.message;
  return { state: found.status, revision: found.revision, liveRevision: found.liveRevision, ...(message === null || message === "" ? {} : { reason: message }) };
}
/**
 * Without a usable echo and without a known status on the list entry: ONE status request (GET /workspace/deployments/{id},
 * what `omega deploy status` reads) over the same connection. The shipped DeploymentClient refuses a list entry with an
 * unknown status, so this serves other DeploymentControlPlane implementations. If it fails, the list entry already read
 * answers instead: the metrics read itself succeeded.
 */
async function statusState(client: DeploymentControlPlane, id: string, listed: DeploymentState): Promise<DeploymentState> {
  try { return listedState(await client.get(id)); } catch { return listed; }
}
/** Why a deployment with no live revision has no samples, or (with older points in the window) that it is not live: one line. */
function notLiveLine(name: string, state: DeploymentState, empty: boolean): string {
  const detail = `${name} is ${state.state} (revision ${state.revision} ${state.state === "failed" ? "failed" : `is ${state.state}`}${state.reason === undefined ? "" : `: ${state.reason}`})`;
  if (!empty) return `Not live: ${detail}; these points are from before it stopped serving.`;
  return `${state.state === "failed" ? "No samples" : "No samples yet"}: ${detail}`;
}
/** What a live deployment with no points in the window says: when samples arrive, or that the chosen window holds none. */
function noPointsLine(parsed: DeployArgs, name: string, interval: number, start: string, end: string): string {
  if (ownField(parsed, "start") !== undefined || ownField(parsed, "end") !== undefined) {
    return `No samples between ${start} and ${end}: samples arrive every ${interval} s while a revision is live; widen the window, or omit --start and --end for the last hour.`;
  }
  return `No samples yet: ${name} is live and samples arrive every ${interval} s; retry in ${interval <= 60 ? "a minute" : `${Math.ceil(interval / 60)} minutes`}.`;
}
export async function deployMetricsCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const query = metricsQuery(parsed), name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  try {
    const found = await session.find(name);
    if (session.client.metrics === undefined) throw new Error("This deployment client does not support metrics.");
    const result = await session.client.metrics(found.id, query);
    const { value, lines, empty, interval, start, end } = metricsOutput(result, found.id, name);
    // Sources in order: the answer's echo; else the list entry find() already read (no extra request); else, only when that
    // entry has no known status, one status request.
    const listed = listedState(found);
    const state = echoedState(result, listed) ?? (STATES.includes(listed.state) ? listed : await statusState(session.client, found.id, listed));
    if (state.state !== "live" && state.liveRevision === null) {
      // Nothing is serving, so nothing new is sampled: say why instead of a table of zeros (points from before it stopped
      // serving still show). Exit 1, as `omega deploy status` does for a deployment that is not live, so a script never
      // reads "no data" as success.
      if (ownField(parsed, "json") === true) { session.emit({ ...value, state }, []); return 1; }
      if (!empty) session.emit(value, lines);
      const check = session.statusCommand(name);
      const next = check === undefined ? PROFILE_REGISTRY_NOTE : session.safe(check) === check ? `Check it with: ${check}` : undefined;
      for (const line of [notLiveLine(name, state, empty), ...(next === undefined ? [] : [next])]) io.printError(session.safe(line));
      return 1;
    }
    session.emit(value, empty ? [...lines, noPointsLine(parsed, name, interval, start, end)] : lines);
    return 0;
  } catch (error) {
    // fi-deployment: a control plane with an invalid sampling interval answers 404 metrics_off; say so rather than "not found".
    if (error instanceof DeploymentClientError && error.serverCode === "metrics_off") {
      throw new Error("Metrics are off on this control plane: its OMEGA_WORKSPACE_DEPLOY_METRICS_INTERVAL_S setting is invalid (whole seconds, 10 to 300). Ask its operator to correct it.");
    }
    throw managementFailure(error, parsed);
  }
}
