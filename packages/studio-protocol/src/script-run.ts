// Orchestration-script runs: a chat orchestration script's run, recorded as a Studio run. The run record and its two
// event kinds carry facts about the run only (its kind, status, times, a one-line title, the approval and the sandbox
// receipt). Every validator here refuses a key the protocol does not name, which keeps script text, args, output and
// secrets out of the store. Browser-safe: no Node or `@omega/core` import.

/** The `kind` every orchestration-script run carries. */
export const STUDIO_SCRIPT_RUN_KIND = "orchestration-script" as const;
/** The statuses an orchestration-script run can have: running, then one of the three end statuses. */
export const STUDIO_SCRIPT_RUN_STATUSES = ["running", "done", "failed", "refused"] as const;
/** One of the orchestration-script run statuses. */
export type StudioScriptRunStatus = (typeof STUDIO_SCRIPT_RUN_STATUSES)[number];
/** The kinds of event an orchestration-script run holds: the approval decision and the sandbox receipt. */
export const STUDIO_SCRIPT_RUN_EVENT_KINDS = ["script.approval", "script.receipt"] as const;
/** One of the orchestration-script run event kinds. */
export type StudioScriptRunEventKind = (typeof STUDIO_SCRIPT_RUN_EVENT_KINDS)[number];
/** Who approved or denied a script: the operator at the approval card, or the automatic gate. */
export const STUDIO_SCRIPT_RUN_APPROVERS = ["operator", "auto"] as const;
/** The decisions an approval event records. */
export const STUDIO_SCRIPT_RUN_DECISIONS = ["approved", "denied"] as const;
/** The choices an approval card can offer: approve this run only, or for the session. */
export const STUDIO_SCRIPT_RUN_CHOICES = ["once", "session"] as const;
/** Where an approval was decided. */
export const STUDIO_SCRIPT_RUN_SURFACES = ["console", "terminal"] as const;
/** An orchestration-script run id: `osr-` and 16 lowercase base32 characters. */
export const STUDIO_SCRIPT_RUN_ID_PATTERN = "^osr-[a-z2-7]{16}$";
/** A SHA-256 digest of the script, as 64 lowercase hex characters. */
export const STUDIO_SCRIPT_RUN_SHA256_PATTERN = "^[0-9a-f]{64}$";
/** A receipt's refusal or failure code, such as `network_disabled` or `script.error`. */
export const STUDIO_SCRIPT_RUN_REASON_PATTERN = "^[a-z0-9_.-]{1,64}$";
/** A title: one line, so no control character and no line or paragraph separator (its length is bounded apart). */
export const STUDIO_SCRIPT_RUN_TITLE_PATTERN = "^[^\\u0000-\\u001f\\u007f\\u2028\\u2029]+$";
/** An ISO-8601 instant with a date, a time to the second (optionally a fraction) and `Z` or an offset. */
export const STUDIO_SCRIPT_RUN_INSTANT_PATTERN =
  "^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$";
/**
 * Bounds every producer and consumer shares, in characters: `title`, `id` (a thread or session id), `backend`, `image`,
 * `probe` and `status` (a receipt's). `events` is the most events one run holds; `page` and `defaultPage` bound the list.
 */
export const STUDIO_SCRIPT_RUN_LIMITS = {
  title: 120, id: 200, backend: 32, image: 300, probe: 64, status: 32, events: 64, page: 200, defaultPage: 50
} as const;

/** Body of PUT /studio/v1/script-runs/{runId}: creates or updates the run (the run id is in the path). */
export interface StudioScriptRunRecord {
  kind: typeof STUDIO_SCRIPT_RUN_KIND;
  /** The chat thread, when known; at most 200 characters. */
  threadId?: string | null;
  /** The chat session; at most 200 characters. */
  sessionId?: string | null;
  status: StudioScriptRunStatus;
  /** An ISO-8601 instant. */
  startedAt: string;
  /** An ISO-8601 instant; required (not null) when the status is done, failed or refused. */
  endedAt?: string | null;
  /** One line of 1 to 120 characters. */
  title: string;
}
/** A stored script run, as the list and the detail return it. */
export interface StudioScriptRun {
  /** Matches {@link STUDIO_SCRIPT_RUN_ID_PATTERN}. */
  runId: string;
  kind: typeof STUDIO_SCRIPT_RUN_KIND;
  threadId: string | null;
  sessionId: string | null;
  status: StudioScriptRunStatus;
  startedAt: string;
  endedAt: string | null;
  title: string;
  /** When the server first stored the run. */
  createdAt: string;
  /** When the server last stored a change to the run. */
  updatedAt: string;
}
/** The approval decision on a script: who decided, what, when, and the size and digest of the script (not its text). */
export interface StudioScriptApprovalEvent {
  kind: "script.approval";
  approver: (typeof STUDIO_SCRIPT_RUN_APPROVERS)[number];
  decision: (typeof STUDIO_SCRIPT_RUN_DECISIONS)[number];
  /** An ISO-8601 instant. */
  at: string;
  /** Matches {@link STUDIO_SCRIPT_RUN_SHA256_PATTERN}. */
  scriptSha256: string;
  /** The script's UTF-8 length in bytes: a whole number, 0 or more. */
  bytes: number;
  /** The script's line count: a whole number, 0 or more. */
  lines: number;
  /** The option taken, sent only when the approval card offered a choice. */
  choice?: (typeof STUDIO_SCRIPT_RUN_CHOICES)[number];
  /** Who approved, as the decider's display (1 to 200 characters), sent when another surface decided. */
  approvedBy?: string;
  /** Where the decision was taken: the Console or the chat's terminal card. */
  surface?: (typeof STUDIO_SCRIPT_RUN_SURFACES)[number];
}
/** The sandbox receipt of a script run: where it ran, the probe, the attempt, how it ended and its lane counts. */
export interface StudioScriptReceiptEvent {
  kind: "script.receipt";
  /** `docker`, `bwrap`, `darwin`, `inline`, or null when no sandbox opened; at most 32 characters. */
  backend: string | null;
  /** The full image reference with its digest (docker), or null; at most 300 characters. */
  image: string | null;
  /** Scripts run without a network. */
  network: "none";
  /** `ok`, or the probe's reason (`failed`, `unavailable`, `not_run`, `inline`); 1 to 64 characters. */
  probe: string;
  /** A whole number, 0 or more. */
  attempt: number;
  /** How the run ended in chat: `done`, `failed`, `refused` or `paused`; 1 to 32 characters. */
  status: string;
  /** The refusal or failure code (matches {@link STUDIO_SCRIPT_RUN_REASON_PATTERN}), or null. */
  reason: string | null;
  /** Lanes that finished (`done`, replayed ones included) and lanes that failed: whole numbers, 0 or more. */
  lanes: { done: number; failed: number };
}
/** Body of POST /studio/v1/script-runs/{runId}/events: one of the two event kinds. */
export type StudioScriptRunEvent = StudioScriptApprovalEvent | StudioScriptReceiptEvent;
/** A stored event: the event plus the server's stamps, its sequence number in the run and when it was stored. */
export type StudioScriptRunEventView = StudioScriptRunEvent & { seq: number; recordedAt: string };
/** One stored run with its events in sequence order. */
export interface StudioScriptRunDetail extends StudioScriptRun { events: StudioScriptRunEventView[] }
/** A page of stored runs, newest `startedAt` first; `nextOffset` is null on the last page. */
export interface StudioScriptRunListPage { runs: StudioScriptRun[]; total: number; nextOffset: number | null }
/** A run's events in sequence order. */
export interface StudioScriptRunEventList { events: StudioScriptRunEventView[] }
/** The list's query: `limit` 1 to 200 (default 50), `offset` 0 or more (default 0), and an exact `sessionId`. */
export interface StudioScriptRunListQuery { limit?: number; offset?: number; sessionId?: string }
/** A validator's answer: the checked value, or the field it refused (a body key, `lanes.<key>`, or `$` for the whole body) and why. */
export type StudioScriptRunParseResult<T> = { ok: true; value: T } | { ok: false; field: string; message: string };

type Refusal = { ok: false; field: string; message: string };
type Body = Record<string, unknown>;
const refuse = (field: string, message: string): Refusal => ({ ok: false, field, message });
const isObject = (value: unknown): value is Body =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const own = (body: Body, name: string): unknown => Object.hasOwn(body, name) ? body[name] : undefined;
const length = (value: string): number => Array.from(value).length;
const matches = (pattern: string, value: string): boolean => new RegExp(pattern, "u").test(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown, max: number): value is string => typeof value === "string" && length(value) >= 1 && length(value) <= max;
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Whether the value is an ISO-8601 instant ({@link STUDIO_SCRIPT_RUN_INSTANT_PATTERN}) naming a real calendar day. */
export function isStudioScriptRunInstant(value: unknown): value is string {
  if (typeof value !== "string" || !matches(STUDIO_SCRIPT_RUN_INSTANT_PATTERN, value)) return false;
  const [year, month, day] = [Number(value.slice(0, 4)), Number(value.slice(5, 7)), Number(value.slice(8, 10))];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= (month === 2 && !leap ? 28 : DAYS[month - 1]!) && Number.isFinite(Date.parse(value));
}

/** Whether the value is an orchestration-script run id ({@link STUDIO_SCRIPT_RUN_ID_PATTERN}). */
export function isStudioScriptRunId(value: unknown): value is string {
  return typeof value === "string" && matches(STUDIO_SCRIPT_RUN_ID_PATTERN, value);
}

/** The first key of the body outside `allowed`, as a refusal naming it (prefixed for a nested object). */
function unknownKey(body: Body, allowed: readonly string[], prefix = ""): Refusal | undefined {
  const extra = Object.keys(body).find((name) => !allowed.includes(name));
  return extra === undefined ? undefined : refuse(`${prefix}${extra}`, `${prefix}${extra} is not a field of this body`);
}

const RECORD_FIELDS = ["kind", "threadId", "sessionId", "status", "startedAt", "endedAt", "title"] as const;
const APPROVAL_FIELDS = ["kind", "approver", "decision", "at", "scriptSha256", "bytes", "lines", "choice", "approvedBy", "surface"] as const;
const RECEIPT_FIELDS = ["kind", "backend", "image", "network", "probe", "attempt", "status", "reason", "lanes"] as const;

/**
 * Checks the body of PUT /studio/v1/script-runs/{runId}. Refuses a body that is not an object, a key the record does not
 * name (the refusal's field is that key), and a field outside its bounds; endedAt is required when the status is not
 * running. The value it returns holds the sent fields only.
 */
export function parseStudioScriptRunRecord(value: unknown): StudioScriptRunParseResult<StudioScriptRunRecord> {
  if (!isObject(value)) return refuse("$", "the run record must be a JSON object");
  const extra = unknownKey(value, RECORD_FIELDS);
  if (extra !== undefined) return extra;
  if (own(value, "kind") !== STUDIO_SCRIPT_RUN_KIND) return refuse("kind", `kind must be "${STUDIO_SCRIPT_RUN_KIND}"`);
  const status = own(value, "status");
  if (!STUDIO_SCRIPT_RUN_STATUSES.some((name) => name === status)) return refuse("status", `status must be one of ${STUDIO_SCRIPT_RUN_STATUSES.join(", ")}`);
  const ids: Partial<Record<"threadId" | "sessionId", string | null>> = {};
  for (const name of ["threadId", "sessionId"] as const) {
    const id = own(value, name);
    if (id === undefined) continue;
    if (id !== null && !isText(id, STUDIO_SCRIPT_RUN_LIMITS.id)) return refuse(name, `${name} must be null or 1 to ${STUDIO_SCRIPT_RUN_LIMITS.id} characters`);
    ids[name] = id;
  }
  const startedAt = own(value, "startedAt");
  if (!isStudioScriptRunInstant(startedAt)) return refuse("startedAt", "startedAt must be an ISO-8601 instant");
  const endedAt = own(value, "endedAt");
  if (endedAt !== undefined && endedAt !== null && !isStudioScriptRunInstant(endedAt)) return refuse("endedAt", "endedAt must be an ISO-8601 instant or null");
  if (status !== "running" && (endedAt === undefined || endedAt === null)) return refuse("endedAt", `endedAt is required when the status is ${String(status)}`);
  const title = own(value, "title");
  if (!isText(title, STUDIO_SCRIPT_RUN_LIMITS.title) || !matches(STUDIO_SCRIPT_RUN_TITLE_PATTERN, title)) {
    return refuse("title", `title must be one line of 1 to ${STUDIO_SCRIPT_RUN_LIMITS.title} characters`);
  }
  return {
    ok: true,
    value: {
      kind: STUDIO_SCRIPT_RUN_KIND, ...(ids.threadId === undefined ? {} : { threadId: ids.threadId }),
      ...(Object.hasOwn(ids, "sessionId") && ids.sessionId !== undefined ? { sessionId: ids.sessionId } : {}), status: status as StudioScriptRunStatus, startedAt,
      ...(endedAt === undefined ? {} : { endedAt: endedAt as string | null }), title
    }
  };
}

function parseApproval(body: Body): StudioScriptRunParseResult<StudioScriptApprovalEvent> {
  const extra = unknownKey(body, APPROVAL_FIELDS);
  if (extra !== undefined) return extra;
  const [approver, decision, at, sha, bytes, lines, choice, approvedBy, surface] =
    [own(body, "approver"), own(body, "decision"), own(body, "at"), own(body, "scriptSha256"), own(body, "bytes"), own(body, "lines"), own(body, "choice"),
      own(body, "approvedBy"), own(body, "surface")];
  if (!STUDIO_SCRIPT_RUN_APPROVERS.some((name) => name === approver)) return refuse("approver", "approver must be operator or auto");
  if (!STUDIO_SCRIPT_RUN_DECISIONS.some((name) => name === decision)) return refuse("decision", "decision must be approved or denied");
  if (!isStudioScriptRunInstant(at)) return refuse("at", "at must be an ISO-8601 instant");
  if (typeof sha !== "string" || !matches(STUDIO_SCRIPT_RUN_SHA256_PATTERN, sha)) return refuse("scriptSha256", "scriptSha256 must be 64 lowercase hex characters");
  if (!isCount(bytes)) return refuse("bytes", "bytes must be a whole number, 0 or more");
  if (!isCount(lines)) return refuse("lines", "lines must be a whole number, 0 or more");
  if (choice !== undefined && !STUDIO_SCRIPT_RUN_CHOICES.some((name) => name === choice)) return refuse("choice", "choice must be once or session");
  if (approvedBy !== undefined && (!isText(approvedBy, 200) || !matches(STUDIO_SCRIPT_RUN_TITLE_PATTERN, approvedBy))) {
    return refuse("approvedBy", "approvedBy must be one line of 1 to 200 characters");
  }
  if (surface !== undefined && !STUDIO_SCRIPT_RUN_SURFACES.some((name) => name === surface)) return refuse("surface", "surface must be console or terminal");
  return {
    ok: true,
    value: {
      kind: "script.approval", approver: approver as StudioScriptApprovalEvent["approver"], decision: decision as StudioScriptApprovalEvent["decision"],
      at, scriptSha256: sha, bytes, lines, ...(choice === undefined ? {} : { choice: choice as NonNullable<StudioScriptApprovalEvent["choice"]> }),
      ...(approvedBy === undefined ? {} : { approvedBy: approvedBy as string }),
      ...(surface === undefined ? {} : { surface: surface as NonNullable<StudioScriptApprovalEvent["surface"]> })
    }
  };
}

function parseReceipt(body: Body): StudioScriptRunParseResult<StudioScriptReceiptEvent> {
  const extra = unknownKey(body, RECEIPT_FIELDS);
  if (extra !== undefined) return extra;
  const limits = STUDIO_SCRIPT_RUN_LIMITS;
  const [backend, image, network, probe, attempt, status, reason, lanes] =
    [own(body, "backend"), own(body, "image"), own(body, "network"), own(body, "probe"), own(body, "attempt"), own(body, "status"), own(body, "reason"), own(body, "lanes")];
  if (backend !== null && !isText(backend, limits.backend)) return refuse("backend", `backend must be null or 1 to ${limits.backend} characters`);
  if (image !== null && !isText(image, limits.image)) return refuse("image", `image must be null or 1 to ${limits.image} characters`);
  if (network !== "none") return refuse("network", 'network must be "none"');
  if (!isText(probe, limits.probe)) return refuse("probe", `probe must be 1 to ${limits.probe} characters`);
  if (!isCount(attempt)) return refuse("attempt", "attempt must be a whole number, 0 or more");
  if (!isText(status, limits.status)) return refuse("status", `status must be 1 to ${limits.status} characters`);
  if (reason !== null && (typeof reason !== "string" || !matches(STUDIO_SCRIPT_RUN_REASON_PATTERN, reason))) {
    return refuse("reason", "reason must be null or 1 to 64 of a-z, 0-9, _ . -");
  }
  if (!isObject(lanes)) return refuse("lanes", "lanes must be an object with done and failed");
  const extraLane = unknownKey(lanes, ["done", "failed"], "lanes.");
  if (extraLane !== undefined) return extraLane;
  for (const name of ["done", "failed"] as const) if (!isCount(own(lanes, name))) return refuse(`lanes.${name}`, `lanes.${name} must be a whole number, 0 or more`);
  return {
    ok: true,
    value: { kind: "script.receipt", backend, image, network, probe, attempt, status, reason, lanes: { done: lanes.done as number, failed: lanes.failed as number } }
  };
}

/**
 * Checks the body of POST /studio/v1/script-runs/{runId}/events: a `script.approval` or a `script.receipt` event.
 * Refuses a body that is not an object, another kind (field `kind`), a key the event does not name (the refusal's field
 * is that key, `lanes.<key>` inside lanes), and a field outside its bounds.
 */
export function parseStudioScriptRunEvent(value: unknown): StudioScriptRunParseResult<StudioScriptRunEvent> {
  if (!isObject(value)) return refuse("$", "the event must be a JSON object");
  const kind = own(value, "kind");
  if (kind === "script.approval") return parseApproval(value);
  if (kind === "script.receipt") return parseReceipt(value);
  return refuse("kind", `kind must be one of ${STUDIO_SCRIPT_RUN_EVENT_KINDS.join(", ")}`);
}

/**
 * Checks the list's query string: `limit` 1 to 200 (default 50), `offset` 0 or more (default 0) and `sessionId` 1 to 200
 * characters, each given at most once. Another parameter is refused with its name as the field.
 */
export function parseStudioScriptRunListQuery(params: URLSearchParams): StudioScriptRunParseResult<{ limit: number; offset: number; sessionId?: string }> {
  const names = [...new Set(params.keys())];
  const extra = names.find((name) => !["limit", "offset", "sessionId"].includes(name));
  if (extra !== undefined) return refuse(extra, `${extra} is not a parameter of this list`);
  const repeated = names.find((name) => params.getAll(name).length > 1);
  if (repeated !== undefined) return refuse(repeated, `${repeated} must be given once`);
  const [limit, offset, sessionId] = [params.get("limit"), params.get("offset"), params.get("sessionId")];
  const size = limit === null ? STUDIO_SCRIPT_RUN_LIMITS.defaultPage : /^[0-9]{1,4}$/.test(limit) ? Number(limit) : 0;
  if (size < 1 || size > STUDIO_SCRIPT_RUN_LIMITS.page) return refuse("limit", `limit must be a whole number from 1 to ${STUDIO_SCRIPT_RUN_LIMITS.page}`);
  const skip = offset === null ? 0 : /^[0-9]{1,15}$/.test(offset) ? Number(offset) : -1;
  if (!Number.isSafeInteger(skip) || skip < 0) return refuse("offset", "offset must be a whole number, 0 or more");
  if (sessionId !== null && !isText(sessionId, STUDIO_SCRIPT_RUN_LIMITS.id)) return refuse("sessionId", `sessionId must be 1 to ${STUDIO_SCRIPT_RUN_LIMITS.id} characters`);
  return { ok: true, value: { limit: size, offset: skip, ...(sessionId === null ? {} : { sessionId }) } };
}
