import { StudioProtocolError } from "./errors.js";
import { refuseProviderFileId } from "./provider-file-id.js";
import { isJsonObject, type JsonValue } from "./json.js";

/** The protocol name every run feedback body and reply carries. */
export const STUDIO_RUN_FEEDBACK_PROTOCOL = "studio-run-feedback/1";
/** Bounds every producer and consumer shares; `correction` is its serialised size in bytes; `items` is the most one run holds. */
export const STUDIO_RUN_FEEDBACK_LIMITS = { key: 128, value: 10_000, comment: 10_000, correction: 64 * 1024, items: 1000, page: 200, defaultPage: 50 } as const;
/** A feedback key: a letter or digit, then letters, digits and . _ : - (so "correctness" and "thumbs" fit). */
export const STUDIO_RUN_FEEDBACK_KEY_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$";
/** The sources a stored feedback item can name. */
export const STUDIO_RUN_FEEDBACK_SOURCES = ["api", "studio", "eval"] as const;
/** One of the feedback sources. */
export type StudioRunFeedbackSource = typeof STUDIO_RUN_FEEDBACK_SOURCES[number];
/** The header a Studio page sends so its writes say "studio"; any other value (and "eval", which is reserved) is an "api" write. */
export const STUDIO_RUN_FEEDBACK_SOURCE_HEADER = "x-omega-feedback-source";
/** A feedback value: a string, a number or a boolean. */
export type StudioRunFeedbackValue = string | number | boolean;
/** One human judgement on a run, as a client sends it: at least one of score, value, comment or correction (null counts as not sent). */
export interface StudioRunFeedbackRequest {
  readonly key: string;
  readonly score?: number | boolean | null;
  readonly value?: StudioRunFeedbackValue | null;
  readonly comment?: string;
  readonly correction?: JsonValue;
}
/** A stored item: the fields the caller did not send are null, plus the server-assigned id, the run, the source, the actor and the time. */
export interface StudioRunFeedback {
  readonly protocol: typeof STUDIO_RUN_FEEDBACK_PROTOCOL;
  readonly id: string;
  readonly runId: string;
  readonly key: string;
  readonly score: number | boolean | null;
  readonly value: StudioRunFeedbackValue | null;
  readonly comment: string | null;
  readonly correction: JsonValue;
  readonly source: StudioRunFeedbackSource;
  readonly actor: string;
  readonly createdAt: string;
  /** In a server reply: whether the calling actor wrote this item, so it may delete it. Never stored. */
  readonly mine?: boolean;
}
/** A page of a run's feedback, newest first; `nextCursor` (opaque) is null on the last page. */
export interface StudioRunFeedbackList {
  readonly protocol: typeof STUDIO_RUN_FEEDBACK_PROTOCOL;
  readonly feedback: readonly StudioRunFeedback[];
  readonly nextCursor: string | null;
}
/** The 201 answer to a write: the stored item (with mine true) under the protocol name. */
export interface StudioRunFeedbackCreated { readonly protocol: typeof STUDIO_RUN_FEEDBACK_PROTOCOL; readonly feedback: StudioRunFeedback }
/** The query a client sends to list a run's feedback: an exact key, a page size and an opaque cursor. */
export interface StudioRunFeedbackQuery { readonly key?: string; readonly limit?: number; readonly cursor?: string }
/** The answer to a delete: the id and run of the removed item, with deleted true. */
export interface StudioRunFeedbackDeleted {
  readonly protocol: typeof STUDIO_RUN_FEEDBACK_PROTOCOL; readonly id: string; readonly runId: string; readonly deleted: true;
}

/** Builds the 400 invalid_request error for a bad feedback field at the given path. */
export function invalidFeedback(path: string, message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_request", `${path}: ${message}`, 400, { path });
}
const keyExec = RegExp.prototype.exec.bind(new RegExp(STUDIO_RUN_FEEDBACK_KEY_PATTERN));
const own = (body: Record<string, unknown>, name: string): unknown => Object.hasOwn(body, name) ? body[name] : undefined;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const encoder = new TextEncoder();

function fields(value: unknown, required: string[], optional: string[]): Record<string, unknown> {
  if (!isJsonObject(value)) throw invalidFeedback("$", "expected an object");
  const unknown = Object.keys(value).find((name) => !required.includes(name) && !optional.includes(name));
  if (unknown !== undefined) throw invalidFeedback(`$.${unknown}`, "unknown field");
  const missing = required.find((name) => !Object.hasOwn(value, name));
  if (missing !== undefined) throw invalidFeedback(`$.${missing}`, "is required");
  return value;
}
/** A feedback key as the list filter and the run-list filter take it: the same pattern as a written key. */
export function parseStudioRunFeedbackKey(key: unknown, path = "$.key"): string {
  if (typeof key !== "string" || keyExec(key) === null) throw invalidFeedback(path, `must be 1 to ${STUDIO_RUN_FEEDBACK_LIMITS.key} letters, digits or . _ : -, starting with a letter or digit`);
  return key;
}
function score(body: Record<string, unknown>): number | boolean | null {
  const value = own(body, "score");
  if (value === undefined || value === null || typeof value === "boolean") return value ?? null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidFeedback("$.score", "must be a finite number, a boolean or null");
  return value;
}
function valueOf(body: Record<string, unknown>): StudioRunFeedbackValue | null {
  const value = own(body, "value");
  if (value === undefined || value === null || typeof value === "boolean") return value ?? null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length <= STUDIO_RUN_FEEDBACK_LIMITS.value) return value;
  throw invalidFeedback("$.value", `must be a string of at most ${STUDIO_RUN_FEEDBACK_LIMITS.value} characters, a finite number, a boolean or null`);
}
function commentOf(body: Record<string, unknown>, nullable: boolean): string | null {
  const value = own(body, "comment");
  if (value === undefined || (nullable && value === null)) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > STUDIO_RUN_FEEDBACK_LIMITS.comment) throw invalidFeedback("$.comment", `must be a string of 1 to ${STUDIO_RUN_FEEDBACK_LIMITS.comment} characters`);
  return value;
}
function correctionOf(body: Record<string, unknown>): JsonValue {
  const value = own(body, "correction") as JsonValue | undefined;
  if (value === undefined) return null;
  if (encoder.encode(JSON.stringify(value)).length > STUDIO_RUN_FEEDBACK_LIMITS.correction) throw invalidFeedback("$.correction", `must serialise to at most ${STUDIO_RUN_FEEDBACK_LIMITS.correction} bytes`);
  return value;
}
/** Checks a client's feedback body and returns it with only the fields that were sent. */
export function parseStudioRunFeedbackRequest(value: unknown): StudioRunFeedbackRequest {
  refuseProviderFileId(value);
  const body = fields(value, ["key"], ["score", "value", "comment", "correction"]);
  const key = parseStudioRunFeedbackKey(own(body, "key"));
  const [scored, valued, comment, correction] = [score(body), valueOf(body), commentOf(body, false), correctionOf(body)];
  if (scored === null && valued === null && comment === null && correction === null) throw invalidFeedback("$", "needs at least one of score, value, comment or correction");
  return {
    key, ...(scored === null ? {} : { score: scored }), ...(valued === null ? {} : { value: valued }),
    ...(comment === null ? {} : { comment }), ...(correction === null ? {} : { correction })
  };
}
/** Checks a stored feedback item from a server reply. */
export function parseStudioRunFeedback(value: unknown): StudioRunFeedback {
  const body = fields(value, ["protocol", "id", "runId", "key", "score", "value", "comment", "correction", "source", "actor", "createdAt"], ["mine"]);
  const [id, runId, actor, createdAt, mine, source] = [own(body, "id"), own(body, "runId"), own(body, "actor"), own(body, "createdAt"), own(body, "mine"), own(body, "source")];
  if (own(body, "protocol") !== STUDIO_RUN_FEEDBACK_PROTOCOL || !text(id) || !text(runId) || !text(actor) || !text(createdAt) || !Number.isFinite(Date.parse(createdAt))) throw invalidFeedback("$", "invalid run feedback");
  if (!STUDIO_RUN_FEEDBACK_SOURCES.some((name) => name === source)) throw invalidFeedback("$.source", "must be api, studio or eval");
  if (Object.hasOwn(body, "mine") && typeof mine !== "boolean") throw invalidFeedback("$.mine", "must be a boolean");
  return {
    protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id, runId, key: parseStudioRunFeedbackKey(own(body, "key")), score: score(body), value: valueOf(body),
    comment: commentOf(body, true), correction: correctionOf(body), source: source as StudioRunFeedbackSource, actor, createdAt, ...(typeof mine === "boolean" ? { mine } : {})
  };
}
/** Checks a page of feedback from a server reply. */
export function parseStudioRunFeedbackList(value: unknown): StudioRunFeedbackList {
  const body = fields(value, ["protocol", "feedback", "nextCursor"], []);
  const [list, next] = [own(body, "feedback"), own(body, "nextCursor")];
  if (own(body, "protocol") !== STUDIO_RUN_FEEDBACK_PROTOCOL || !Array.isArray(list) || !(next === null || text(next))) throw invalidFeedback("$", "invalid run feedback list");
  return { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: list.map(parseStudioRunFeedback), nextCursor: next };
}
/** Checks the answer to a feedback write. */
export function parseStudioRunFeedbackCreated(value: unknown): StudioRunFeedbackCreated {
  const body = fields(value, ["protocol", "feedback"], []);
  if (own(body, "protocol") !== STUDIO_RUN_FEEDBACK_PROTOCOL) throw invalidFeedback("$", "invalid run feedback answer");
  return { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: parseStudioRunFeedback(own(body, "feedback")) };
}
/** The list's query: `key` an exact key, `limit` 1 to 200 (default 50), `cursor` an opaque string the server gave. */
export function parseStudioRunFeedbackQuery(params: URLSearchParams): { key?: string; limit: number; cursor?: string } {
  const one = (name: string): string | undefined => {
    const all = params.getAll(name);
    if (all.length > 1) throw invalidFeedback(`$.${name}`, "must be given once");
    return all[0];
  };
  const [key, limit, cursor] = [one("key"), one("limit"), one("cursor")];
  const size = limit === undefined ? STUDIO_RUN_FEEDBACK_LIMITS.defaultPage : /^[0-9]{1,4}$/.test(limit) ? Number(limit) : 0;
  if (size < 1 || size > STUDIO_RUN_FEEDBACK_LIMITS.page) throw invalidFeedback("$.limit", `must be a whole number from 1 to ${STUDIO_RUN_FEEDBACK_LIMITS.page}`);
  if (cursor !== undefined && cursor === "") throw invalidFeedback("$.cursor", "must not be empty");
  return { ...(key === undefined ? {} : { key: parseStudioRunFeedbackKey(key) }), limit: size, ...(cursor === undefined ? {} : { cursor }) };
}
/** Checks the answer to a feedback delete. */
export function parseStudioRunFeedbackDeleted(value: unknown): StudioRunFeedbackDeleted {
  const body = fields(value, ["protocol", "id", "runId", "deleted"], []);
  const [id, runId] = [own(body, "id"), own(body, "runId")];
  if (own(body, "protocol") !== STUDIO_RUN_FEEDBACK_PROTOCOL || !text(id) || !text(runId) || own(body, "deleted") !== true) throw invalidFeedback("$", "invalid run feedback receipt");
  return { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id, runId, deleted: true };
}
