// Local deployments, read-only: what `omega serve` answers about the project's local Docker deployments (the records
// `omega deploy --local-docker` keeps beside the project) so a console can list them over the same URL and bearer token as
// the runs. Three GETs: the list, one deployment with its revisions, and a page of its audit events. Every value is the
// recorded state, with one exception: a deployment the record shows live but whose running server holds a stop (a Studio or
// token stop, POST /studio/v1/deployment/stop) reads as stopped, with who stopped it (`stoppedBy`). omega serve reads that stop
// from the managed live boot through the deploy code's own gate. A live deployment whose running server's stop could not be read,
// or whose container Docker says is gone or not running, reads unknown; the second carries `container: "gone"`. A live deployment
// can carry `runCount`, how many runs its running server lists, read through the same kind of gate. An answer holds names,
// revision numbers, times, the local image tag, the loopback URL, a stop's actor, a run count and the word gone; no setting value,
// token, credential, container id, release command, stop text or host path.
//
// The mapping from a record to these shapes lives here too, so the record reader stays the deploy code's own and the
// wording of an event's message is the protocol's.

import { StudioProtocolError } from "./errors.js";
import type { StudioOperation, StudioOperationParameter } from "./conformance/openapi.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";

/** Where a listed deployment runs. Every item names it, so other sources can be listed beside these. */
export type StudioLocalDeploymentSource = "local-docker";
/** The sources `GET /studio/v1/deployments?source=` takes. */
export const STUDIO_LOCAL_DEPLOYMENT_SOURCES: readonly StudioLocalDeploymentSource[] = ["local-docker"];

/**
 * A deployment's state: `stopped` (stopped by `omega deploy stop`, or a live revision whose running server holds a Studio or token
 * stop), `deploying` (a revision or cutover is reserved and not settled), `live` (a revision serves), `failed` (none serves and the
 * newest revision failed), `none` (none serves) or `unknown` (the record reads live, but its running server's stop could not be read,
 * or Docker answered that its container does not exist or is not running, or that answer could not be read).
 */
export type StudioLocalDeploymentStatus = "live" | "stopped" | "deploying" | "failed" | "none" | "unknown";
/** Every state, in the order the type lists them. */
export const STUDIO_LOCAL_DEPLOYMENT_STATUSES: readonly StudioLocalDeploymentStatus[] = ["live", "stopped", "deploying", "failed", "none", "unknown"];

/** A revision's recorded status. */
export type StudioLocalDeploymentRevisionStatus = "live" | "replaced" | "failed";

/** One item of `GET /studio/v1/deployments`. */
export interface StudioLocalDeployment {
  /** The deployment name (`omega deploy --name`). */
  readonly name: string;
  readonly source: StudioLocalDeploymentSource;
  readonly status: StudioLocalDeploymentStatus;
  /** The loopback URL the deployment's port answers on (`http://127.0.0.1:<port>`); null when the record holds no port. */
  readonly url: string | null;
  /** The revision the record names as current; null when none is. */
  readonly currentRevision: number | null;
  /** The newest time the record holds (its last audit event, else its newest revision or stop); null when it holds none. */
  readonly updatedAt: string | null;
  /** The name of the project this server serves, whose records these are. */
  readonly project: string;
  /**
   * Who stopped a live revision through its running server (a Studio or token stop, the runtime's stop state, which the record
   * does not hold); `status` is then `stopped`. Absent for every other state, a stop the record holds included (its
   * deployment.stopped event names who made it).
   */
  readonly stoppedBy?: StudioLocalDeploymentStopActor;
  /**
   * How many runs the live revision's running server lists (the `total` of its `GET /studio/v1/runs`), read by omega serve with
   * the deployment token sent only to that revision's loopback port. A whole number from 0; absent when the deployment does not
   * read live (a held stop reads stopped, an unreadable one unknown) or the count could not be read. The deployment's own Studio
   * (`url`, its Runs page) lists them.
   */
  readonly runCount?: number;
  /**
   * Set only on an item whose `status` is `unknown` because Docker answered that the live container does not exist or is not
   * running (a redeploy starts it again). Absent otherwise, including when Docker's answer could not be read.
   */
  readonly container?: "gone";
}

/**
 * Who made a runtime stop. An actor Omega records (the deployment token, a signed-in user, this CLI, the service, a dispatch
 * credential) keeps its value and gets its plain-words name; free text a stop request sent reads as `other` with a null name.
 */
export interface StudioLocalDeploymentStopActor {
  readonly actor: string;
  readonly actorDisplayName: string | null;
}

/** One revision of `GET /studio/v1/deployments/{name}`. */
export interface StudioLocalDeploymentRevision {
  /** The revision number. */
  readonly id: number;
  readonly createdAt: string;
  readonly status: StudioLocalDeploymentRevisionStatus;
  /** The local image tag the revision ran; absent when its image was removed. */
  readonly image?: string;
}

/** `GET /studio/v1/deployments/{name}`: the list item and the revisions, newest first. */
export interface StudioLocalDeploymentDetail extends StudioLocalDeployment {
  readonly revisions: readonly StudioLocalDeploymentRevision[];
}

/** One audit event of `GET /studio/v1/deployments/{name}/events`. */
export interface StudioLocalDeploymentEvent {
  readonly at: string;
  /** The recorded action, such as `deployment.revision_live`, `deployment.rolled_back` or `deployment.torn_down`. */
  readonly kind: string;
  /** One sentence for a person: revision numbers only, no host, port, path or error text. */
  readonly message: string;
  /** Who made the change, when the record names it; absent otherwise. */
  readonly actor?: string;
  /** How the record names that actor for a person (or null when it holds no such name); absent when the record has none. */
  readonly actorDisplayName?: string | null;
}

/** `GET /studio/v1/deployments/{name}/events`: newest first, paged as the run list is. */
export interface StudioLocalDeploymentEventPage {
  readonly events: readonly StudioLocalDeploymentEvent[];
  /** Every event the record holds. */
  readonly total: number;
  /** The offset of the next page; null on the last. */
  readonly nextOffset: number | null;
}

/** The query of `GET /studio/v1/deployments` (`StudioClient.listLocalDeployments`). */
export interface StudioLocalDeploymentListQuery {
  readonly source?: StudioLocalDeploymentSource;
}

/** The page query of `GET /studio/v1/deployments/{name}/events` (`StudioClient.listLocalDeploymentEvents`). */
export interface StudioLocalDeploymentEventQuery {
  /** Events per page, 1 to 1000; omitted: every event after `offset`. */
  readonly limit?: number;
  /** Events to skip (default 0). */
  readonly offset?: number;
}

/** What the mapping reads of one recorded revision (the deploy code's record keeps more, which is left out). */
export interface StudioLocalDeploymentRevisionSource {
  readonly revision: number;
  readonly image?: unknown;
  readonly createdAt: string;
  readonly status: string;
  readonly imageRemoved?: unknown;
}

/** What the mapping reads of one recorded audit event. */
export interface StudioLocalDeploymentEventSource {
  readonly at: string;
  readonly action: string;
  readonly outcome?: string;
  readonly revision: number | null;
  readonly previousRevision: number | null;
  readonly actor?: unknown;
  readonly actorDisplayName?: unknown;
}

/** What the mapping reads of a local deployment record. */
export interface StudioLocalDeploymentRecordSource {
  readonly name: string;
  readonly port?: unknown;
  readonly current: number | null;
  readonly revisions: readonly StudioLocalDeploymentRevisionSource[];
  readonly stopped?: unknown;
  readonly pendingCutover?: unknown;
  readonly pendingBootstrap?: unknown;
}

/** The name pattern of a local deployment (the deploy code's own): any other name is not found. */
export const STUDIO_LOCAL_DEPLOYMENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

const present = (record: object, field: string): boolean =>
  Object.hasOwn(record, field) && (record as Record<string, unknown>)[field] !== undefined && (record as Record<string, unknown>)[field] !== null;

/** A record's recorded state, before any runtime stop: what `status` reads when the running server holds no stop. */
export function studioLocalDeploymentRecordedStatus(record: StudioLocalDeploymentRecordSource): StudioLocalDeploymentStatus {
  if (present(record, "stopped")) return "stopped";
  if (present(record, "pendingCutover") || present(record, "pendingBootstrap")) return "deploying";
  if (record.current !== null) return "live";
  const newest = [...record.revisions].sort((a, b) => b.revision - a.revision)[0];
  return newest?.status === "failed" ? "failed" : "none";
}

function newest(times: readonly unknown[]): string | null {
  let found: string | null = null;
  for (const time of times) if (typeof time === "string" && !Number.isNaN(Date.parse(time)) && (found === null || Date.parse(time) > Date.parse(found))) found = time;
  return found;
}

/**
 * A record as a list item: its recorded status, loopback URL, current revision and newest recorded time. `runtimeStop`, the actor of
 * a stop the live revision's running server holds, makes a live record read as stopped by that actor; `runtimeUnreadable` (its stop
 * could not be read, failed or timed out) makes a live record read unknown, not live. `container` "gone" (Docker answered that the
 * live container does not exist or is not running) makes it read unknown too, with `container: "gone"`. Any other state is kept.
 * `runCount`, how many runs that running server lists, is kept only when the final status reads live (not stopped by a held stop,
 * not unknown) and only as a whole number.
 */
export function studioLocalDeploymentOf(record: StudioLocalDeploymentRecordSource, events: readonly StudioLocalDeploymentEventSource[], project: string,
  runtimeStop?: StudioLocalDeploymentStopActor, runtimeUnreadable = false, runCount?: number, container?: "gone"): StudioLocalDeployment {
  const port = Object.hasOwn(record, "port") ? record.port : undefined;
  const stoppedAt = present(record, "stopped") && typeof record.stopped === "object" && Object.hasOwn(record.stopped as object, "at") ? (record.stopped as { at?: unknown }).at : undefined;
  const updatedAt = events.length > 0 ? newest(events.map((event) => event.at)) : newest([...record.revisions.map((item) => item.createdAt), stoppedAt]);
  const recorded = studioLocalDeploymentRecordedStatus(record);
  const folded = recorded === "live" && runtimeStop !== undefined;
  const status: StudioLocalDeploymentStatus = folded ? "stopped" : recorded === "live" && (runtimeUnreadable || container === "gone") ? "unknown" : recorded;
  return {
    name: record.name, source: "local-docker", status,
    url: typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536 ? `http://127.0.0.1:${port}` : null,
    currentRevision: record.current, updatedAt, project,
    ...(folded ? { stoppedBy: { actor: runtimeStop.actor, actorDisplayName: runtimeStop.actorDisplayName } } : {}),
    ...(status === "live" && typeof runCount === "number" && Number.isSafeInteger(runCount) && runCount >= 0 ? { runCount } : {}),
    ...(status === "unknown" && container === "gone" ? { container: "gone" as const } : {})
  };
}

/** A record as the detail answer: the list item (with any runtime stop, run count and gone container, as studioLocalDeploymentOf) and each revision (number, time, status, image tag), newest first. */
export function studioLocalDeploymentDetailOf(record: StudioLocalDeploymentRecordSource, events: readonly StudioLocalDeploymentEventSource[], project: string,
  runtimeStop?: StudioLocalDeploymentStopActor, runtimeUnreadable = false, runCount?: number, container?: "gone"): StudioLocalDeploymentDetail {
  const revisions = [...record.revisions].sort((a, b) => b.revision - a.revision).map((item): StudioLocalDeploymentRevision => {
    const status: StudioLocalDeploymentRevisionStatus = item.status === "live" || item.status === "replaced" ? item.status : "failed";
    const image = Object.hasOwn(item, "image") && typeof item.image === "string" && item.imageRemoved !== true ? item.image : undefined;
    return { id: item.revision, createdAt: item.createdAt, status, ...(image === undefined ? {} : { image }) };
  });
  return { ...studioLocalDeploymentOf(record, events, project, runtimeStop, runtimeUnreadable, runCount, container), revisions };
}

/** The sentence an audit event shows: the action and its revision numbers, nothing else from the record. */
export function studioLocalDeploymentEventMessage(event: StudioLocalDeploymentEventSource): string {
  const { revision, previousRevision: previous } = event;
  const at = revision === null ? "" : ` at revision ${revision}`;
  switch (event.action) {
    case "deployment.revision_live":
      return revision === null ? "A revision went live." : `Revision ${revision} went live${previous === null || previous === revision ? "" : ` after revision ${previous}`}.`;
    case "deployment.revision_failed": return revision === null ? "A revision failed." : `Revision ${revision} failed.`;
    case "deployment.rolled_back":
      return revision === null ? "Rolled back." : `Rolled back: revision ${revision} went live${previous === null ? "" : ` in place of revision ${previous}`}.`;
    case "deployment.stopped": return `Deployment stopped${at}.`;
    case "deployment.started": return `Deployment started${at}.`;
    case "deployment.torn_down": return `Deployment torn down${previous === null ? "" : ` (revision ${previous} was live)`}.`;
    default: return `${event.action}${event.outcome === "failed" ? " failed" : ""}${at}.`;
  }
}

/** One audit event as the API shows it, with the record's `actor` and `actorDisplayName` passed through when the event has them. */
export function studioLocalDeploymentEventOf(event: StudioLocalDeploymentEventSource): StudioLocalDeploymentEvent {
  const actor = Object.hasOwn(event, "actor") ? event.actor : undefined;
  const display = Object.hasOwn(event, "actorDisplayName") ? event.actorDisplayName : undefined;
  return {
    at: event.at, kind: event.action, message: studioLocalDeploymentEventMessage(event),
    ...(typeof actor === "string" ? { actor } : {}), ...(typeof display === "string" || display === null ? { actorDisplayName: display } : {})
  };
}

/** A page of the record's events, newest first: `offset` events skipped, at most `limit` kept. */
export function studioLocalDeploymentEventPageOf(events: readonly StudioLocalDeploymentEventSource[], limit: number, offset: number): StudioLocalDeploymentEventPage {
  const newestFirst = [...events].reverse();
  const shown = newestFirst.slice(offset, offset + limit).map(studioLocalDeploymentEventOf);
  const next = offset + shown.length;
  return { events: shown, total: newestFirst.length, nextOffset: shown.length > 0 && next < newestFirst.length ? next : null };
}

// Strict readers for the typed client: exact keys, known values, else a 502 naming the field.
const bad = (field: string): never => { throw new StudioProtocolError("invalid_request", `Invalid local deployment answer: ${field}`, 502, { field }); };
const isObject = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);
const keysOf = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[], field: string): void => {
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) bad(`${field}.${key}`);
  for (const key of required) if (!Object.hasOwn(value, key)) bad(`${field}.${key}`);
};
const text = (value: unknown, field: string): string => typeof value === "string" && value !== "" ? value : bad(field);
const whole = (value: unknown, field: string): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : bad(field);
const orNull = <T>(value: unknown, read: (item: unknown, field: string) => T, field: string): T | null => value === null ? null : read(value, field);
const ITEM_KEYS = ["name", "source", "status", "url", "currentRevision", "updatedAt", "project"] as const;

function stopActor(input: unknown, field: string): StudioLocalDeploymentStopActor {
  if (!isObject(input)) return bad(field);
  const value = Object.assign(Object.create(null) as Record<string, unknown>, input);
  keysOf(value, ["actor", "actorDisplayName"], [], field);
  const display = value.actorDisplayName;
  if (typeof display !== "string" && display !== null) bad(`${field}.actorDisplayName`);
  return { actor: text(value.actor, `${field}.actor`), actorDisplayName: display as string | null };
}

function item(input: unknown, field: string, extra: readonly string[] = []): StudioLocalDeployment {
  if (!isObject(input)) return bad(field);
  // A null-prototype copy of the answer's own fields: a read never reaches a prototype.
  const value = Object.assign(Object.create(null) as Record<string, unknown>, input);
  keysOf(value, [...ITEM_KEYS, ...extra], ["stoppedBy", "runCount", "container"], field);
  if (Object.hasOwn(value, "stoppedBy") && value.status !== "stopped") bad(`${field}.stoppedBy`);
  if (Object.hasOwn(value, "container") && (value.container !== "gone" || value.status !== "unknown")) bad(`${field}.container`);
  if (!(STUDIO_LOCAL_DEPLOYMENT_SOURCES as readonly unknown[]).includes(value.source)) bad(`${field}.source`);
  if (!(STUDIO_LOCAL_DEPLOYMENT_STATUSES as readonly unknown[]).includes(value.status)) bad(`${field}.status`);
  return {
    name: text(value.name, `${field}.name`), source: value.source as StudioLocalDeploymentSource, status: value.status as StudioLocalDeploymentStatus,
    url: orNull(value.url, text, `${field}.url`), currentRevision: orNull(value.currentRevision, whole, `${field}.currentRevision`),
    updatedAt: orNull(value.updatedAt, text, `${field}.updatedAt`), project: text(value.project, `${field}.project`),
    ...(Object.hasOwn(value, "stoppedBy") ? { stoppedBy: stopActor(value.stoppedBy, `${field}.stoppedBy`) } : {}),
    ...(Object.hasOwn(value, "runCount") ? { runCount: whole(value.runCount, `${field}.runCount`) } : {}),
    ...(Object.hasOwn(value, "container") ? { container: "gone" as const } : {})
  };
}

/** Reads a `GET /studio/v1/deployments` answer strictly. */
export function parseStudioLocalDeployments(value: unknown): StudioLocalDeployment[] {
  if (!Array.isArray(value)) return bad("$");
  return value.map((entry, index) => item(entry, `$[${index}]`));
}

/** Reads a `GET /studio/v1/deployments/{name}` answer strictly. */
export function parseStudioLocalDeploymentDetail(value: unknown): StudioLocalDeploymentDetail {
  const base = item(value, "$", ["revisions"]);
  const revisions = Object.assign(Object.create(null) as Record<string, unknown>, value).revisions;
  if (!Array.isArray(revisions)) return bad("$.revisions");
  return {
    ...base, revisions: revisions.map((input, index): StudioLocalDeploymentRevision => {
      const field = `$.revisions[${index}]`;
      if (!isObject(input)) return bad(field);
      const entry = Object.assign(Object.create(null) as Record<string, unknown>, input);
      keysOf(entry, ["id", "createdAt", "status"], ["image"], field);
      if (!["live", "replaced", "failed"].includes(entry.status as string)) bad(`${field}.status`);
      return { id: whole(entry.id, `${field}.id`), createdAt: text(entry.createdAt, `${field}.createdAt`), status: entry.status as StudioLocalDeploymentRevisionStatus,
        ...(Object.hasOwn(entry, "image") ? { image: text(entry.image, `${field}.image`) } : {}) };
    })
  };
}

/** Reads a `GET /studio/v1/deployments/{name}/events` answer strictly. */
export function parseStudioLocalDeploymentEventPage(input: unknown): StudioLocalDeploymentEventPage {
  if (!isObject(input)) return bad("$");
  const value = Object.assign(Object.create(null) as Record<string, unknown>, input);
  keysOf(value, ["events", "total", "nextOffset"], [], "$");
  if (!Array.isArray(value.events)) return bad("$.events");
  return {
    events: value.events.map((input, index): StudioLocalDeploymentEvent => {
      const field = `$.events[${index}]`;
      if (!isObject(input)) return bad(field);
      const entry = Object.assign(Object.create(null) as Record<string, unknown>, input);
      keysOf(entry, ["at", "kind", "message"], ["actor", "actorDisplayName"], field);
      const display = entry.actorDisplayName;
      if (Object.hasOwn(entry, "actor") && typeof entry.actor !== "string") bad(`${field}.actor`);
      if (Object.hasOwn(entry, "actorDisplayName") && typeof display !== "string" && display !== null) bad(`${field}.actorDisplayName`);
      return { at: text(entry.at, `${field}.at`), kind: text(entry.kind, `${field}.kind`), message: text(entry.message, `${field}.message`),
        ...(Object.hasOwn(entry, "actor") ? { actor: entry.actor as string } : {}),
        ...(Object.hasOwn(entry, "actorDisplayName") ? { actorDisplayName: display as string | null } : {}) };
    }),
    total: whole(value.total, "$.total"), nextOffset: orNull(value.nextOffset, whole, "$.nextOffset")
  };
}

const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const ITEM_PROPERTIES: Readonly<Record<string, StudioJsonSchema>> = {
  name: { type: "string", pattern: STUDIO_LOCAL_DEPLOYMENT_NAME_PATTERN.source, description: "The deployment name." },
  source: { type: "string", enum: [...STUDIO_LOCAL_DEPLOYMENT_SOURCES], description: "Where the deployment runs: local-docker for omega deploy --local-docker." },
  status: { type: "string", enum: [...STUDIO_LOCAL_DEPLOYMENT_STATUSES], description: "The state: stopped, deploying (a reserved revision or cutover), live, failed (none serves and the newest revision failed), none, or unknown (recorded live, but the running server's stop could not be read, or Docker answered that its container does not exist or is not running, or that answer could not be read). A live revision whose running server holds a Studio or token stop reads stopped, with stoppedBy." },
  url: { type: ["string", "null"], description: "The loopback URL of the deployment's port (http://127.0.0.1:<port>); null without a recorded port." },
  currentRevision: { type: ["integer", "null"], minimum: 1, description: "The revision the record names as current; null when none is." },
  updatedAt: { type: ["string", "null"], format: "date-time", description: "The newest time the record holds: its last audit event, else its newest revision or stop." },
  project: { type: "string", description: "The name of the project this server serves." },
  stoppedBy: {
    type: "object", additionalProperties: false, required: ["actor", "actorDisplayName"],
    description: "Who stopped a live revision through its running server (a Studio or token stop, which the record does not hold); status is then stopped. Absent otherwise.",
    properties: {
      actor: { type: "string", description: "The recorded actor (token, user:<id>, omega deploy, service, dispatch:<subject>), or other for free text a stop request sent." },
      actorDisplayName: { type: ["string", "null"], description: "How Omega names that actor for a person; null for other." }
    }
  },
  runCount: { type: "integer", minimum: 0, description: "How many runs the live revision's running server lists (its GET /studio/v1/runs total), read with the deployment token sent only to that revision's loopback port. Absent when the deployment does not read live (a held stop reads stopped, an unreadable one unknown) or the count could not be read. The deployment's own Studio lists the runs." },
  container: { type: "string", enum: ["gone"], description: "Set only when status is unknown because Docker answered that the live container does not exist or is not running; a redeploy starts it again. Absent otherwise, including when Docker's answer could not be read." }
};

/** The component schemas of the three answers (the `local-deployments` fragment of the OpenAPI document). */
export const STUDIO_LOCAL_DEPLOYMENT_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioLocalDeployment: { type: "object", additionalProperties: false, required: [...ITEM_KEYS], properties: ITEM_PROPERTIES },
  StudioLocalDeploymentList: { type: "array", items: ref("StudioLocalDeployment"), description: "The project's local deployments, by name." },
  StudioLocalDeploymentRevision: {
    type: "object", additionalProperties: false, required: ["id", "createdAt", "status"], properties: {
      id: { type: "integer", minimum: 1, description: "The revision number." },
      createdAt: { type: "string", format: "date-time" },
      status: { type: "string", enum: ["live", "replaced", "failed"] },
      image: { type: "string", description: "The local image tag the revision ran; absent when its image was removed." }
    }
  },
  StudioLocalDeploymentDetail: {
    type: "object", additionalProperties: false, required: [...ITEM_KEYS, "revisions"], properties: {
      ...ITEM_PROPERTIES,
      revisions: { type: "array", items: ref("StudioLocalDeploymentRevision"), description: "Every recorded revision, newest first." }
    }
  },
  StudioLocalDeploymentEvent: {
    type: "object", additionalProperties: false, required: ["at", "kind", "message"], properties: {
      at: { type: "string", format: "date-time" },
      kind: { type: "string", description: "The recorded action: deployment.revision_live, deployment.revision_failed, deployment.rolled_back, deployment.stopped, deployment.started or deployment.torn_down." },
      message: { type: "string", description: "One sentence with the revision numbers; no host, port, path or error text." },
      actor: { type: "string", description: "Who made the change, when the record names it; absent otherwise." },
      actorDisplayName: { type: ["string", "null"], description: "How the record names that actor for a person, or null; absent when the record has none." }
    }
  },
  StudioLocalDeploymentEventPage: {
    type: "object", additionalProperties: false, required: ["events", "total", "nextOffset"], properties: {
      events: { type: "array", items: ref("StudioLocalDeploymentEvent"), description: "Newest first." },
      total: { type: "integer", minimum: 0, description: "Every event the record holds." },
      nextOffset: { type: ["integer", "null"], minimum: 0, description: "The offset of the next page; null on the last." }
    }
  }
};

const name: StudioOperationParameter = {
  name: "name", in: "path", description: "The deployment name; a name that is not a local deployment of this project (or whose record cannot be read) is not found.",
  schema: { type: "string", minLength: 1 }
};
const unauthorized = { description: "No valid token: open Studio from the link omega dev printed.", body: "StudioErrorBody" } as const;
const forbidden = { description: "The Host or Origin is not this local server or an allowed origin.", body: "StudioErrorBody" } as const;
const notFound = { description: "not_found: no local deployment of this project has this name.", body: "StudioErrorBody" } as const;

/** The three read operations: the list, one deployment and its events (omega serve only). */
export const STUDIO_LOCAL_DEPLOYMENT_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "listLocalDeployments", serveOnly: true, method: "get", path: "/studio/v1/deployments", tag: "Server",
    summary: "The project's local Docker deployments (omega deploy --local-docker), by name, each with its recorded status, loopback URL, current revision and last change (omega serve only; read from the records, and for a managed live revision its running server's stop state through the deploy gate; a live revision whose running server does not answer that read gets one Docker read of whether its container runs).",
    parameters: [{ name: "source", in: "query", description: "Only deployments from this source; local-docker is the one source (omitted: every source).", schema: { type: "string", enum: [...STUDIO_LOCAL_DEPLOYMENT_SOURCES] } }],
    responses: {
      200: { description: "The deployments, sorted by name.", body: "StudioLocalDeploymentList" },
      400: { description: "invalid_request: an unknown source or query parameter (details.field).", body: "StudioErrorBody" },
      401: unauthorized, 403: forbidden
    }
  },
  {
    operationId: "getLocalDeployment", serveOnly: true, method: "get", path: "/studio/v1/deployments/{name}", tag: "Server",
    summary: "One local Docker deployment: the list fields and every recorded revision (number, time, status, image tag), newest first (omega serve only).",
    parameters: [name],
    responses: { 200: { description: "The deployment.", body: "StudioLocalDeploymentDetail" }, 401: unauthorized, 403: forbidden, 404: notFound }
  },
  {
    operationId: "listLocalDeploymentEvents", serveOnly: true, method: "get", path: "/studio/v1/deployments/{name}/events", tag: "Server",
    summary: "A local Docker deployment's audit events, newest first, as { at, kind, message }, paged by limit and offset with total and nextOffset (null at the end), as the run list is (omega serve only).",
    parameters: [
      name,
      { name: "limit", in: "query", description: "Events per page (integer 1 to 1000); omitted returns every event after offset.", schema: { type: "string", pattern: "^[0-9]+$" } },
      { name: "offset", in: "query", description: "Events to skip (nonnegative safe integer, default 0).", schema: { type: "string", pattern: "^[0-9]+$" } }
    ],
    responses: {
      200: { description: "A page of events.", body: "StudioLocalDeploymentEventPage" },
      400: { description: "invalid_request: limit, offset or an unknown query parameter (details.field).", body: "StudioErrorBody" },
      401: unauthorized, 403: forbidden, 404: notFound
    }
  }
];
