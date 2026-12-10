import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";
import { parseStudioRunFeedbackKey, parseStudioRunFeedbackRequest, type StudioRunFeedback, type StudioRunFeedbackRequest } from "./run-feedback.js";
import type { StudioRunListItem } from "./thread.js";

/** The protocol name every annotation queue reply carries. */
export const STUDIO_ANNOTATION_QUEUE_PROTOCOL = "studio-annotation-queue/1";
/** Bounds every producer and consumer shares; `claimMs` is how long a claimed item is held for its claimer. */
export const STUDIO_ANNOTATION_QUEUE_LIMITS = {
  name: 128, description: 2000, instructions: 10_000, feedbackKeys: 20, note: 10_000, reviewFeedback: 20, runIds: 100,
  page: 200, defaultPage: 50, claimMs: 30 * 60 * 1000
} as const;
/** A queue name: a letter or digit, then letters, digits, spaces and . _ : -. */
export const STUDIO_ANNOTATION_QUEUE_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,127}$";
/** The review states of a queued run. */
export const STUDIO_ANNOTATION_QUEUE_ITEM_STATUSES = ["pending", "done"] as const;
/** One of the item states. */
export type StudioAnnotationQueueItemStatus = typeof STUDIO_ANNOTATION_QUEUE_ITEM_STATUSES[number];
/** Why a run was not added to a queue. */
export const STUDIO_ANNOTATION_QUEUE_SKIP_REASONS = ["not_found", "already_queued"] as const;
/** One of the skip reasons. */
export type StudioAnnotationQueueSkipReason = typeof STUDIO_ANNOTATION_QUEUE_SKIP_REASONS[number];

/** The items waiting and reviewed in a queue; a caller scoped to some runs is never shown them (null). */
export interface StudioAnnotationQueueCounts { readonly pending: number; readonly done: number }
/** A named queue of runs for people to review; fields the creator did not send are null. */
export interface StudioAnnotationQueue {
  readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL;
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly instructions: string | null;
  readonly feedbackKeys: readonly string[] | null;
  readonly createdAt: string;
  readonly actor: string;
  readonly counts: StudioAnnotationQueueCounts | null;
}
/** One run waiting in a queue, or reviewed. */
export interface StudioAnnotationQueueItem {
  readonly id: string;
  readonly runId: string;
  readonly status: StudioAnnotationQueueItemStatus;
  readonly addedAt: string;
  readonly reviewedAt: string | null;
  readonly reviewer: string | null;
}
/** The body that makes a queue. */
export interface StudioAnnotationQueueRequest {
  readonly name: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly feedbackKeys?: readonly string[];
}
/** The 201 answer to a queue create, and the 200 answer to a queue read. */
export interface StudioAnnotationQueueAnswer { readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL; readonly queue: StudioAnnotationQueue }
/** A page of queues, newest first. */
export interface StudioAnnotationQueueList {
  readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL; readonly items: readonly StudioAnnotationQueue[]; readonly nextCursor: string | null;
}
/** The answer to a queue or item delete. */
export interface StudioAnnotationQueueDeleted { readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL; readonly id: string; readonly deleted: true }
/** The body that adds runs to a queue. */
export interface StudioAnnotationQueueAddRequest { readonly runIds: readonly string[] }
/** The answer to adding runs: how many were queued, and each run that was not, with why. */
export interface StudioAnnotationQueueAdded {
  readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL;
  readonly added: number;
  readonly skipped: readonly { readonly runId: string; readonly reason: StudioAnnotationQueueSkipReason }[];
}
/** A page of a queue's items, newest first. */
export interface StudioAnnotationQueueItemList {
  readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL; readonly items: readonly StudioAnnotationQueueItem[]; readonly nextCursor: string | null;
}
/** The 200 answer to a claim: the item held for the caller and the run summary the run list returns. */
export interface StudioAnnotationQueueClaim {
  readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL; readonly item: StudioAnnotationQueueItem; readonly run: StudioRunListItem;
}
/** The body of a review: the feedback to leave on the run, and an optional note. */
export interface StudioAnnotationQueueReviewRequest { readonly feedback: readonly StudioRunFeedbackRequest[]; readonly note?: string }
/** The answer to a review: the item, now done, and the feedback written to the run. */
export interface StudioAnnotationQueueReviewed {
  readonly protocol: typeof STUDIO_ANNOTATION_QUEUE_PROTOCOL; readonly item: StudioAnnotationQueueItem; readonly feedback: readonly StudioRunFeedback[];
}
/** The query that pages queues or items; `status` applies to items only. */
export interface StudioAnnotationQueueQuery { readonly limit: number; readonly cursor?: string; readonly status?: StudioAnnotationQueueItemStatus }

/** Builds the 400 invalid_request error for a bad queue field at the given path. */
export function invalidAnnotationQueue(path: string, message: string, status: 400 | 422 = 400): StudioProtocolError {
  return new StudioProtocolError("invalid_request", `${path}: ${message}`, status, { path });
}
const nameExec = RegExp.prototype.exec.bind(new RegExp(STUDIO_ANNOTATION_QUEUE_NAME_PATTERN));
const own = (body: Record<string, unknown>, name: string): unknown => Object.hasOwn(body, name) ? body[name] : undefined;

function fields(value: unknown, required: string[], optional: string[]): Record<string, unknown> {
  if (!isJsonObject(value)) throw invalidAnnotationQueue("$", "expected an object");
  const unknown = Object.keys(value).find((name) => !required.includes(name) && !optional.includes(name));
  if (unknown !== undefined) throw invalidAnnotationQueue(`$.${unknown}`, "unknown field");
  const missing = required.find((name) => !Object.hasOwn(value, name));
  if (missing !== undefined) throw invalidAnnotationQueue(`$.${missing}`, "is required");
  return value;
}
function boundedText(body: Record<string, unknown>, name: string, max: number): string | undefined {
  const value = own(body, name);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalidAnnotationQueue(`$.${name}`, `must be a string of 1 to ${max} characters`);
  return value;
}
/** Checks the body that makes a queue and returns it with only the fields that were sent. */
export function parseStudioAnnotationQueueRequest(value: unknown): StudioAnnotationQueueRequest {
  const body = fields(value, ["name"], ["description", "instructions", "feedbackKeys"]);
  const name = own(body, "name");
  if (typeof name !== "string" || nameExec(name) === null) {
    throw invalidAnnotationQueue("$.name", `must be 1 to ${STUDIO_ANNOTATION_QUEUE_LIMITS.name} letters, digits, spaces or . _ : -, starting with a letter or digit`);
  }
  const description = boundedText(body, "description", STUDIO_ANNOTATION_QUEUE_LIMITS.description);
  const instructions = boundedText(body, "instructions", STUDIO_ANNOTATION_QUEUE_LIMITS.instructions);
  const keys = own(body, "feedbackKeys");
  let feedbackKeys: string[] | undefined;
  if (keys !== undefined) {
    if (!Array.isArray(keys) || keys.length > STUDIO_ANNOTATION_QUEUE_LIMITS.feedbackKeys) {
      throw invalidAnnotationQueue("$.feedbackKeys", `must be a list of at most ${STUDIO_ANNOTATION_QUEUE_LIMITS.feedbackKeys} feedback keys`);
    }
    feedbackKeys = keys.map((key, index) => parseStudioRunFeedbackKey(key, `$.feedbackKeys[${index}]`));
    if (new Set(feedbackKeys).size !== feedbackKeys.length) throw invalidAnnotationQueue("$.feedbackKeys", "must not repeat a key");
  }
  return { name, ...(description === undefined ? {} : { description }), ...(instructions === undefined ? {} : { instructions }), ...(feedbackKeys === undefined ? {} : { feedbackKeys }) };
}
/** Checks the body that adds runs to a queue: 1 to 100 distinct run ids. */
export function parseStudioAnnotationQueueAddRequest(value: unknown): StudioAnnotationQueueAddRequest {
  const body = fields(value, ["runIds"], []);
  const ids = own(body, "runIds");
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > STUDIO_ANNOTATION_QUEUE_LIMITS.runIds) {
    throw invalidAnnotationQueue("$.runIds", `must be a list of 1 to ${STUDIO_ANNOTATION_QUEUE_LIMITS.runIds} run ids`);
  }
  ids.forEach((id, index) => {
    if (typeof id !== "string" || id.length < 1 || id.length > 4096) throw invalidAnnotationQueue(`$.runIds[${index}]`, "must be a run id");
  });
  return { runIds: [...new Set(ids as string[])] };
}
/**
 * Checks a review body. The body's own shape is a 400; an invalid feedback item inside it is a 422 that names the item
 * (`$.feedback[1].key: ...`) so nothing is written.
 */
export function parseStudioAnnotationQueueReviewRequest(value: unknown): StudioAnnotationQueueReviewRequest {
  const body = fields(value, ["feedback"], ["note"]);
  const list = own(body, "feedback");
  if (!Array.isArray(list) || list.length < 1 || list.length > STUDIO_ANNOTATION_QUEUE_LIMITS.reviewFeedback) {
    throw invalidAnnotationQueue("$.feedback", `must be a list of 1 to ${STUDIO_ANNOTATION_QUEUE_LIMITS.reviewFeedback} feedback items`);
  }
  const note = boundedText(body, "note", STUDIO_ANNOTATION_QUEUE_LIMITS.note);
  const feedback = list.map((item, index) => {
    try { return parseStudioRunFeedbackRequest(item); } catch (error) {
      if (!(error instanceof StudioProtocolError)) throw error;
      const at = error.details !== undefined && isJsonObject(error.details) && typeof error.details.path === "string" ? error.details.path : "$";
      const path = `$.feedback[${index}]${at.slice(1)}`;
      throw new StudioProtocolError("invalid_request", `${path}${error.message.slice(at.length)}`, 422, { path });
    }
  });
  return { feedback, ...(note === undefined ? {} : { note }) };
}
/** The list query: `limit` 1 to 200 (default 50), an opaque `cursor`, and for items an exact `status`. */
export function parseStudioAnnotationQueueQuery(params: URLSearchParams, allowed: readonly string[] = ["limit", "cursor"]): StudioAnnotationQueueQuery {
  const unknown = [...params.keys()].find((name) => !allowed.includes(name));
  if (unknown !== undefined) throw invalidAnnotationQueue(`$.${unknown}`, "unknown query parameter");
  const one = (name: string): string | undefined => {
    const all = params.getAll(name);
    if (all.length > 1) throw invalidAnnotationQueue(`$.${name}`, "must be given once");
    return all[0];
  };
  const [limit, cursor, status] = [one("limit"), one("cursor"), one("status")];
  const size = limit === undefined ? STUDIO_ANNOTATION_QUEUE_LIMITS.defaultPage : /^[0-9]{1,4}$/.test(limit) ? Number(limit) : 0;
  if (size < 1 || size > STUDIO_ANNOTATION_QUEUE_LIMITS.page) throw invalidAnnotationQueue("$.limit", `must be a whole number from 1 to ${STUDIO_ANNOTATION_QUEUE_LIMITS.page}`);
  if (cursor === "") throw invalidAnnotationQueue("$.cursor", "must not be empty");
  if (status !== undefined && !(STUDIO_ANNOTATION_QUEUE_ITEM_STATUSES as readonly string[]).includes(status)) throw invalidAnnotationQueue("$.status", "must be pending or done");
  return { limit: size, ...(cursor === undefined ? {} : { cursor }), ...(status === undefined ? {} : { status: status as StudioAnnotationQueueItemStatus }) };
}
/** Whether a delete asks to remove a queue that still has pending items: `?force=true` only. */
export function parseStudioAnnotationQueueForce(params: URLSearchParams): boolean {
  const unknown = [...params.keys()].find((name) => name !== "force");
  if (unknown !== undefined) throw invalidAnnotationQueue(`$.${unknown}`, "unknown query parameter");
  const values = params.getAll("force");
  if (values.length === 0) return false;
  if (values.length > 1 || (values[0] !== "true" && values[0] !== "false")) throw invalidAnnotationQueue("$.force", "must be true or false");
  return values[0] === "true";
}

/** What a claim may ask: `skip` passes over items (up to 100 distinct ids, repeated `skip=`), `item` names one pending item; not both. */
export interface StudioAnnotationQueueClaimQuery { readonly skip: readonly string[]; readonly item?: string }
/** The claim query: repeated `skip` ids to pass over, or one `item` id to claim; anything else is a 400. */
export function parseStudioAnnotationQueueClaimQuery(params: URLSearchParams): StudioAnnotationQueueClaimQuery {
  const unknown = [...params.keys()].find((name) => name !== "skip" && name !== "item");
  if (unknown !== undefined) throw invalidAnnotationQueue(`$.${unknown}`, "unknown query parameter");
  const id = (name: string, value: string): string => {
    if (value.length < 1 || value.length > 4096) throw invalidAnnotationQueue(`$.${name}`, "must be an item id");
    return value;
  };
  const skip = [...new Set(params.getAll("skip").map((value) => id("skip", value)))];
  if (skip.length > STUDIO_ANNOTATION_QUEUE_LIMITS.runIds) throw invalidAnnotationQueue("$.skip", `must name at most ${STUDIO_ANNOTATION_QUEUE_LIMITS.runIds} items`);
  const items = params.getAll("item");
  if (items.length > 1) throw invalidAnnotationQueue("$.item", "must be given once");
  if (items.length === 1 && skip.length > 0) throw invalidAnnotationQueue("$.item", "cannot be combined with skip");
  return items.length === 1 ? { skip, item: id("item", items[0]!) } : { skip };
}
