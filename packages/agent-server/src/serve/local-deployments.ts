// The local deployments read API on omega serve (one concern): GET /studio/v1/deployments, /deployments/{name} and
// /deployments/{name}/events answer from the project's local Docker deployment records, read with the deploy code's own
// reader (readLocalRecord; derivedRecordEvents for a record from before events). The front server admits each request as it
// admits the runs list (the bearer token, then the action table's deployment:read), so this mount only answers. Read-only:
// GET only. A record that reads live gets one more read, through `runtimeStop`: the stop state its running server holds (a Studio
// or token stop, POST /studio/v1/deployment/stop, which the record does not hold). omega serve passes the deploy code's own gate
// (liveRuntimeStop: the managed boot proven, its port on loopback, only then the token file read); the mount itself runs no Docker
// and opens no token or credential file. A stop read folds into the answer as status stopped with `stoppedBy`, the actor named by
// localActorKnownName (free text reads as "other" with no name); its reason and any free text stay out. The answer shapes and
// the event sentences are studio-protocol's (local-deployments.ts). A record that reads live gets one more read, through
// `runtimeRuns`: how many runs its running server lists, answered as `runCount` so serve's Studio links to that deployment's own
// Runs page with its count. omega serve passes the deploy code's own gate there too (liveRunCount: the live boot proven, its port
// on loopback, only then the token file read); the count is the only part of that reply the answer carries. The count is read
// after the stop read and only when that leaves the deployment live, and both reads share one bound: at most four at once for a
// list answer, each within runtimeReadTimeoutMs. A record that reads live whose running server did not answer the stop read (an
// unmanaged record has none to ask; a managed one's read can be unreadable) gets one more read, through `runtimeContainer`:
// whether Docker says its container runs. omega serve passes readLiveContainer (local-deployments-container.ts), one container
// inspect call. A container Docker says is gone or not running reads unknown with `container: "gone"`; an unreadable, late or
// failed read reads unknown with no key. It runs after the stop read and before the count, in the same bound. A record that
// cannot be read is left out of the list and answers 404 as an unknown name does; why goes to this server's log only.

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  STUDIO_LOCAL_DEPLOYMENT_SOURCES, StudioProtocolError, studioLocalDeploymentDetailOf, studioLocalDeploymentEventPageOf,
  studioLocalDeploymentOf, studioLocalDeploymentRecordedStatus, type StudioLocalDeploymentEventSource, type StudioLocalDeploymentStopActor
} from "@omega/studio-protocol";
import { derivedRecordEvents, localActorKnownName } from "../deploy/local-docker-events.js";
import { readLocalRecord, recordDirectory, type LocalDeploymentRecord } from "../deploy/local-record.js";
import type { readRuntimeStop } from "../deploy/local-runtime-stop.js";
import type { LiveContainerRead } from "./local-deployments-container.js";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";

const LIST = "/studio/v1/deployments";
const ONE = /^\/studio\/v1\/deployments\/([^/]+)(\/events)?$/;
const CONTROL = /^\/studio\/v1\/deployments\/([^/]+)\/(stop|resume)$/;
const MAX_LIMIT = 1000;
const MAX_CONTROL_BODY_BYTES = 4_096;
const MAX_REASON_CHARS = 280;

/** Local deployment stop/resume hooks enabled under `omega dev` (absent under `omega serve`). */
export interface LocalDeploymentsControlOptions {
  readonly stop: (name: string, input: { readonly cancelInFlight?: boolean; readonly reason?: string }) => Promise<void>;
  readonly resume: (name: string) => Promise<void>;
}

/** What the local deployments mount reads: the project root, its name, and where a read failure is told. */
export interface LocalDeploymentsMountOptions {
  /** The project omega serve serves: its `.omega/deploy/local/<name>/deployment.json` records are the ones listed. */
  readonly projectRoot: string;
  /** The project's name (omega.studio.json), shown as each deployment's `project`. */
  readonly project: () => string;
  /**
   * Told why a record could not be read (the server log); the answer holds no path or error text. A run count read that throws
   * is told as a LocalRunCountReadError, with nothing of what it threw.
   */
  readonly onReadError?: (name: string, error: unknown) => void;
  /**
   * The stop state a live record's running server holds, read only for a record that reads live. No stop, or undefined (no running
   * server to ask, e.g. an unmanaged deployment), leaves the recorded state; unreadable (`readable` false), a throw, or no answer within
   * `runtimeReadTimeoutMs` reads unknown, never live. Absent: none is read.
   */
  readonly runtimeStop?: (name: string, record: LocalDeploymentRecord) => Promise<LocalRuntimeStopRead | undefined>;
  /**
   * The most one runtime read may take (default 5000 ms): a late stop read reads unknown; a late run count read leaves `runCount`
   * out, and a run count read keeps 5000 ms or less whatever this says.
   */
  readonly runtimeReadTimeoutMs?: number;
  /**
   * How many runs a live record's running server lists, read only when the final status reads live: the record reads live and its
   * runtime stop read leaves it live (no stop held, none unreadable). Undefined, a value that is not a whole number, a throw, or no
   * answer within `runtimeReadTimeoutMs` leaves `runCount` out. Absent: no count is read.
   */
  readonly runtimeRuns?: (name: string, record: LocalDeploymentRecord) => Promise<number | undefined>;
  /**
   * Whether a live record's container runs, read only for a record that reads live whose runtime stop read did not answer (no
   * running server to ask, or an unreadable stop read); a held stop and an answered stop read get none. Gone reads unknown with
   * `container: "gone"`; unreadable, a throw, or no answer within `runtimeReadTimeoutMs` reads unknown with no key; running or
   * undefined leaves the state. Absent: no container is read.
   */
  readonly runtimeContainer?: (name: string, record: LocalDeploymentRecord) => Promise<LiveContainerRead | undefined>;
  /**
   * Optional stop/resume actions for `POST /studio/v1/deployments/{name}/stop` and `/resume` (used by `omega dev` so Studio can
   * stop and resume this project's local Docker deployments). Absent under `omega serve`, where this mount stays read-only.
   */
  readonly control?: LocalDeploymentsControlOptions;
}

/**
 * What onReadError gets when a live record's run count read throws: one constant error. What the read threw (its message, stack
 * or cause, which can hold a path, a reply or the deployment token) is dropped, so a log of it names the deployment alone.
 */
export class LocalRunCountReadError extends Error {
  constructor() {
    super("The run count could not be read.");
    this.name = "LocalRunCountReadError";
  }
}

/** At most this many records' runtime reads (stop, container and run count reads, one after the other per record) run at once for one list answer. */
const RUNTIME_READS_AT_ONCE = 4;
/** The most a run count read may take, whatever runtimeReadTimeoutMs says: the deploy code's own count read bound. */
const RUN_COUNT_READ_MAX_MS = 5_000;

/** What a runtime stop read answers: readRuntimeStop's shape. */
export type LocalRuntimeStopRead = Awaited<ReturnType<typeof readRuntimeStop>>;

const invalid = (field: string, message: string) => new StudioProtocolError("invalid_request", message, 400, { field });
const notFound = () => new StudioProtocolError("not_found", "No local deployment has this name.", 404);

function onlyParams(params: URLSearchParams, allowed: readonly string[], what: string): void {
  const unknown = [...params.keys()].find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw invalid(unknown, `${what} takes ${allowed.length === 0 ? "no query parameter" : allowed.join(" and ")}, not ${unknown}`);
}

function listInteger(params: URLSearchParams, field: string, fallback: number, min: number, max: number): number {
  const values = params.getAll(field);
  if (values.length === 0) return fallback;
  const text = values[0]!, value = Number(text);
  if (values.length > 1 || !/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) throw invalid(field, `${field} must be an integer from ${min} to ${max}`);
  return value;
}

/** Every recorded event of a record, oldest first: the record's own list, else what a record from before them shows. */
function eventsOf(record: LocalDeploymentRecord): readonly StudioLocalDeploymentEventSource[] {
  const stored: readonly StudioLocalDeploymentEventSource[] = Array.isArray(record.events) ? record.events : derivedRecordEvents(record);
  return stored.map(shownActor);
}

/**
 * An event with its actor as the API shows it. An actor Omega records (this CLI, the deployment token, a signed-in user, the
 * service, a dispatch credential) keeps its value and gets its plain-words name. Free text a stop request sent as `by` can hold an
 * address or a note, so it reads as "other" with no name. An event with no actor carries neither field. A display name stored on
 * the event is not used: the name comes from the actor alone.
 */
function shownActor(event: StudioLocalDeploymentEventSource): StudioLocalDeploymentEventSource {
  const base: StudioLocalDeploymentEventSource = { at: event.at, action: event.action, revision: event.revision, previousRevision: event.previousRevision,
    ...(event.outcome === undefined ? {} : { outcome: event.outcome }) };
  const actor = Object.hasOwn(event, "actor") ? event.actor : undefined;
  if (typeof actor !== "string") return base;
  const named = localActorKnownName(actor);
  return named === undefined ? { ...base, actor: "other", actorDisplayName: null } : { ...base, actor, actorDisplayName: named };
}

/** A runtime stop's actor as the API shows it: shownActor's rule (a known actor and its name, else "other" with no name). */
function stopActorOf(by: unknown): StudioLocalDeploymentStopActor {
  const named = typeof by === "string" ? localActorKnownName(by) : undefined;
  return named === undefined || typeof by !== "string" ? { actor: "other", actorDisplayName: null } : { actor: by, actorDisplayName: named };
}

/** The front-server mount that answers the three local deployments GETs from the project's records (token access). */
export function createLocalDeploymentsMount(options: LocalDeploymentsMountOptions): ServeMount {
  const directory = path.dirname(recordDirectory(options.projectRoot, "x"));
  const read = (name: string): LocalDeploymentRecord | undefined => {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) return undefined; // STUDIO_LOCAL_DEPLOYMENT_NAME_PATTERN, as a literal
    try {
      const record = readLocalRecord(options.projectRoot, name);
      return record === undefined || !Array.isArray(record.revisions) ? undefined : { ...record, name };
    } catch (error) {
      options.onReadError?.(name, error);
      return undefined;
    }
  };
  const timeoutMs = Object.hasOwn(options, "runtimeReadTimeoutMs") && typeof options.runtimeReadTimeoutMs === "number" ? options.runtimeReadTimeoutMs : 5_000;
  /**
   * The stop a live record's running server holds: its actor, "unreadable" (unreadable, failed or late), "answered" (read, with no
   * stop held), or undefined (not live, or none read).
   */
  const runtimeStopOf = async (record: LocalDeploymentRecord): Promise<StudioLocalDeploymentStopActor | "unreadable" | "answered" | undefined> => {
    if (options.runtimeStop === undefined || studioLocalDeploymentRecordedStatus(record) !== "live") return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = await Promise.race([options.runtimeStop(record.name, record), new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), timeoutMs); })]);
      if (read === undefined) return undefined;
      if (read === "late" || !read.readable) return "unreadable";
      return read.stop !== undefined ? stopActorOf(read.stop.by) : "answered";
    } catch (error) {
      options.onReadError?.(record.name, error);
      return "unreadable";
    } finally { clearTimeout(timer); }
  };
  /** Whether a live record's container runs: the read's answer, "unreadable" when it throws or is late, or undefined (not live, or none read). */
  const containerOf = async (record: LocalDeploymentRecord): Promise<LiveContainerRead | undefined> => {
    if (options.runtimeContainer === undefined || studioLocalDeploymentRecordedStatus(record) !== "live") return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = await Promise.race([options.runtimeContainer(record.name, record), new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), timeoutMs); })]);
      return read === "late" ? "unreadable" : read;
    } catch (error) {
      options.onReadError?.(record.name, error);
      return "unreadable";
    } finally { clearTimeout(timer); }
  };
  /** The run count of a live record's running server; undefined when the record does not read live, or no count is read in time. */
  const runCountOf = async (record: LocalDeploymentRecord): Promise<number | undefined> => {
    if (options.runtimeRuns === undefined || studioLocalDeploymentRecordedStatus(record) !== "live") return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const count = await Promise.race([options.runtimeRuns(record.name, record),
        new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.min(timeoutMs, RUN_COUNT_READ_MAX_MS)); })]);
      return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
    } catch {
      options.onReadError?.(record.name, new LocalRunCountReadError());
      return undefined;
    } finally { clearTimeout(timer); }
  };
  /**
   * A record's runtime reads, one after the other: its stop; then, when the stop read did not answer (none to ask, or unreadable),
   * its container; then its run count only when both leave it live (no stop held, none unreadable, the container not gone).
   */
  const runtimeReadsOf = async (record: LocalDeploymentRecord) => {
    const stop = await runtimeStopOf(record);
    if (stop !== undefined && stop !== "unreadable" && stop !== "answered") return { stop, unreadable: false, count: undefined, container: undefined };
    const read = stop === "answered" ? undefined : await containerOf(record);
    const unreadable = stop === "unreadable" || read === "unreadable" || read === "gone";
    return { stop: undefined, unreadable, count: unreadable ? undefined : await runCountOf(record), container: read === "gone" ? "gone" as const : undefined };
  };
  const answer = async (context: ServeMountContext): Promise<unknown> => {
    const params = new URLSearchParams(context.search ?? "");
    if (context.pathname === LIST) {
      onlyParams(params, ["source"], "the deployment list");
      const sources = params.getAll("source");
      if (sources.length > 1 || sources.some((source) => !(STUDIO_LOCAL_DEPLOYMENT_SOURCES as readonly string[]).includes(source))) {
        throw invalid("source", `source must be one of ${STUDIO_LOCAL_DEPLOYMENT_SOURCES.join(", ")}`);
      }
      const names = existsSync(directory) ? readdirSync(directory).filter((name) => /^[a-z][a-z0-9-]{0,39}$/.test(name)).sort() : [];
      const project = options.project();
      const records = names.flatMap((name) => { const record = read(name); return record === undefined ? [] : [record]; });
      const reads: Awaited<ReturnType<typeof runtimeReadsOf>>[] = new Array(records.length);
      for (let start = 0; start < records.length; start += RUNTIME_READS_AT_ONCE) {
        (await Promise.all(records.slice(start, start + RUNTIME_READS_AT_ONCE).map(runtimeReadsOf))).forEach((read, index) => { reads[start + index] = read; });
      }
      return records.map((record, index) => { const { stop, unreadable, count, container } = reads[index]!;
        return studioLocalDeploymentOf(record, eventsOf(record), project, stop, unreadable, count, container); });
    }
    const match = ONE.exec(context.pathname);
    let name: string;
    try { name = decodeURIComponent(match![1]!); } catch { throw notFound(); }
    const record = read(name);
    if (match![2] === undefined) {
      onlyParams(params, [], "a deployment");
      if (record === undefined) throw notFound();
      const { stop, unreadable, count, container } = await runtimeReadsOf(record);
      return studioLocalDeploymentDetailOf(record, eventsOf(record), options.project(), stop, unreadable, count, container);
    }
    onlyParams(params, ["limit", "offset"], "a deployment's events");
    const limit = listInteger(params, "limit", Number.POSITIVE_INFINITY, 1, MAX_LIMIT);
    const offset = listInteger(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
    if (record === undefined) throw notFound();
    return studioLocalDeploymentEventPageOf(eventsOf(record), limit, offset);
  };
  const readControlBody = async (req: ServeMountContext["req"]): Promise<{ readonly cancelInFlight?: boolean; readonly reason?: string }> => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
      bytes += buf.length;
      if (bytes > MAX_CONTROL_BODY_BYTES) throw invalid("body", "Request body is too large.");
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (text.length === 0) return {};
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw invalid("body", "Request body must be valid JSON."); }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw invalid("body", "Request body must be a JSON object.");
    }
    const obj = parsed as Record<string, unknown>;
    const cancelInFlight = Object.hasOwn(obj, "cancelInFlight") ? obj["cancelInFlight"] : undefined;
    if (cancelInFlight !== undefined && typeof cancelInFlight !== "boolean") {
      throw invalid("cancelInFlight", "cancelInFlight must be a boolean.");
    }
    const reason = Object.hasOwn(obj, "reason") ? obj["reason"] : undefined;
    if (reason !== undefined && (typeof reason !== "string" || reason.length > MAX_REASON_CHARS)) {
      throw invalid("reason", `reason must be a string of at most ${MAX_REASON_CHARS} characters.`);
    }
    return {
      ...(cancelInFlight !== undefined ? { cancelInFlight } : {}),
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {})
    };
  };
  const answerControl = async (context: ServeMountContext): Promise<unknown> => {
    const match = CONTROL.exec(context.pathname);
    let name: string;
    try { name = decodeURIComponent(match![1]!); } catch { throw notFound(); }
    const action = match![2] as "stop" | "resume";
    const existing = read(name);
    if (existing === undefined) throw notFound();
    const body = action === "stop" ? await readControlBody(context.req) : {};
    try {
      if (action === "stop") await options.control!.stop(name, body);
      else await options.control!.resume(name);
    } catch (error) {
      if (error instanceof StudioProtocolError) throw error;
      const message = error instanceof Error && error.message.trim().length > 0
        ? error.message.trim()
        : `Could not ${action} local deployment ${name}.`;
      throw new StudioProtocolError("deploy_unavailable", message, 409);
    }
    const updated = read(name) ?? existing;
    const { stop, unreadable, count, container } = await runtimeReadsOf(updated);
    return studioLocalDeploymentOf(updated, eventsOf(updated), options.project(), stop, unreadable, count, container);
  };
  return {
    name: "local-deployments",
    matches: (request) =>
      (request.method === "GET" && (request.pathname === LIST || ONE.test(request.pathname)))
      || (options.control !== undefined && request.method === "POST" && CONTROL.test(request.pathname)),
    access: () => "token",
    async handle(context) {
      try {
        const result = context.method === "POST" ? await answerControl(context) : await answer(context);
        context.sendJson(200, result, false, context.cors);
      } catch (error) {
        if (error instanceof StudioProtocolError) context.sendJson(error.status, error.toJSON(), false, context.cors);
        else {
          options.onReadError?.("", error);
          context.sendError(500, "server_error", "The local deployments could not be read on this server.", context.cors);
        }
      }
    }
  };
}
