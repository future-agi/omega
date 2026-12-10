// Typed run-list filters: one concern, the mapping from a caller's filter object to what the run list endpoint takes
// (`GET /studio/v1/runs`: status, traceId, project, feedbackKey, feedbackValue, limit, offset) and to the filters
// `runs.iterate` applies on the client to each page (entryId, since, before). The client-side terms mean what the
// matching terms mean in `omega runs search` (packages/cli/src/runs-query.ts): `entry:` is a glob over the run's
// entry id, `since:` keeps runs created at or after the time, and the end bound keeps runs created before it.
import { RemoteAgentError } from "./errors.js";
import type { RemoteRunListItem } from "./types.js";

/** A feedback filter: runs with feedback under `key`, and with `value` as that feedback's text value when given. */
export interface RemoteRunFeedbackFilter {
  /** The feedback key, as `omega runs feedback add` writes it. */
  readonly key: string;
  /** The feedback's text value to match exactly. */
  readonly value?: string;
}

/** The filters the run list endpoint applies before it takes a page. */
export interface RemoteRunListFilters {
  /** Runs recorded into this tracing project: one id of at most 128 characters. Not used with `threadId`. */
  readonly project?: string;
  /** Runs with feedback under this key (and value). Not used with `threadId`. */
  readonly feedback?: RemoteRunFeedbackFilter;
  /** `true` keeps failed runs only: the same as `status: "failed"`, so it is not given with `status`. */
  readonly errorOnly?: boolean;
}

/** A time bound: a Date, epoch milliseconds or an ISO 8601 date-time string. */
export type RemoteRunTimeBound = Date | number | string;

/** The filters `runs.iterate` applies to every page on the client, as `omega runs search` does. */
export interface RemoteRunClientFilters {
  /** A glob over the run's entry id: `*` matches any run of characters and `?` one character. */
  readonly entryId?: string;
  /** Runs created at or after this time. */
  readonly since?: RemoteRunTimeBound;
  /** Runs created before this time. */
  readonly before?: RemoteRunTimeBound;
}

/** Options for `runs.iterate`: the list filters, the client-side filters, and `limit` as the page size. */
export interface RemoteRunIterateOptions extends RemoteRunListFilters, RemoteRunClientFilters {
  /** One thread's runs; the list then takes status, limit and offset only. */
  readonly threadId?: string;
  /** A run status, or a list of statuses. */
  readonly status?: string | readonly string[];
  /** One trace's runs. */
  readonly traceId?: string;
  /** Page size, a whole number from 1 to 1000 (default 100). */
  readonly limit?: number;
  /** Where the first page starts (default 0). */
  readonly offset?: number;
}

const CLIENT_SIDE = ["entryId", "since", "before"] as const;
const NOT_CARRIED = ["tags", "metadata"] as const;
const invalid = (message: string): RemoteAgentError => new RemoteAgentError(null, "invalid_request", message);
const own = (options: object, key: string): unknown => Object.hasOwn(options, key) ? (options as Record<string, unknown>)[key] : undefined;

/** Refuses the filters a run list item cannot answer (it carries no tags or metadata), naming each. */
function refuseNotCarried(options: object): void {
  const given = NOT_CARRIED.filter((name) => own(options, name) !== undefined);
  if (given.length > 0) {
    throw invalid(`${given.join(" and ")} ${given.length === 1 ? "is" : "are"} not a run list filter: run list items carry no tags or metadata. ` +
      "Filter on status, traceId, project, feedback or errorOnly (runs.list), entryId, since or before (runs.iterate), or use `omega runs search`.");
  }
}

/**
 * The server query for `options`: project, feedbackKey, feedbackValue, and status "failed" for `errorOnly: true`.
 * With `allowClientSide` false (runs.list), entryId, since and before are refused by name: they need every page.
 */
export function runListServerQuery(options: object, allowClientSide: boolean): { project?: string; feedbackKey?: string; feedbackValue?: string; status?: "failed" } {
  refuseNotCarried(options);
  if (!allowClientSide) {
    const given = CLIENT_SIDE.filter((name) => own(options, name) !== undefined);
    if (given.length > 0) {
      throw invalid(`${given.join(", ")} ${given.length === 1 ? "is" : "are"} not filtered by the run list endpoint. ` +
        "Use runs.iterate, which applies entryId, since and before to every page on the client, or `omega runs search`.");
    }
  }
  const project = own(options, "project"), feedback = own(options, "feedback"), errorOnly = own(options, "errorOnly");
  const threadId = own(options, "threadId");
  const out: { project?: string; feedbackKey?: string; feedbackValue?: string; status?: "failed" } = Object.create(null);
  if (project !== undefined) {
    if (typeof project !== "string" || project === "" || project.length > 128) throw invalid("project is one tracing project id of 1 to 128 characters.");
    out.project = project;
  }
  if (feedback !== undefined) {
    if (feedback === null || typeof feedback !== "object" || Array.isArray(feedback)) throw invalid("feedback is an object: { key, value? }.");
    const key = own(feedback, "key"), value = own(feedback, "value");
    if (typeof key !== "string" || key === "") throw invalid("feedback.key is a non-empty feedback key.");
    if (value !== undefined && typeof value !== "string") throw invalid("feedback.value is a string: the feedback's text value.");
    out.feedbackKey = key;
    if (value !== undefined) out.feedbackValue = value;
  }
  if ((out.project !== undefined || out.feedbackKey !== undefined) && threadId !== undefined) {
    throw invalid("project and feedback filter the run list across threads; a threadId's run list takes status, limit and offset only.");
  }
  if (errorOnly !== undefined) {
    if (typeof errorOnly !== "boolean") throw invalid("errorOnly is a boolean.");
    if (errorOnly && own(options, "status") !== undefined) throw invalid("errorOnly is the same as status \"failed\"; give one of them.");
    if (errorOnly) Object.defineProperty(out, "status", { value: "failed", enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function timeOf(value: unknown, name: string): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value
    : typeof value === "string" && /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw invalid(`${name} is a Date, epoch milliseconds or an ISO 8601 date-time such as 2026-01-31T12:00:00Z.`);
  return ms;
}

/** `*` matches any run of characters and `?` one character; the same rule as `omega runs search`'s `entry:`. */
export function runEntryGlob(pattern: string, text: string): boolean {
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    const ch = pattern[p];
    if (p < pattern.length && ch === "*") { star = p++; mark = t; }
    else if (p < pattern.length && (ch === "?" || ch === text[t])) { p++; t++; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** The client-side predicate for entryId, since and before; undefined when none is given. */
export function runClientFilter(options: object): ((run: RemoteRunListItem) => boolean) | undefined {
  const entryId = own(options, "entryId"), since = own(options, "since"), before = own(options, "before");
  if (entryId !== undefined && (typeof entryId !== "string" || entryId === "")) throw invalid("entryId is a non-empty entry id or glob.");
  const from = since === undefined ? undefined : timeOf(since, "since");
  const to = before === undefined ? undefined : timeOf(before, "before");
  if (entryId === undefined && from === undefined && to === undefined) return undefined;
  return (run) => {
    if (entryId !== undefined && (run.entryId === null || run.entryId === undefined || !runEntryGlob(entryId as string, run.entryId))) return false;
    const created = Date.parse(run.createdAt);
    if (from !== undefined && !(created >= from)) return false;
    if (to !== undefined && !(created < to)) return false;
    return true;
  };
}
