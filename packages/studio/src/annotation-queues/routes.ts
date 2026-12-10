import { createId } from "@omega/core";
import {
  invalidAnnotationQueue, parseStudioAnnotationQueueAddRequest, parseStudioAnnotationQueueClaimQuery, parseStudioAnnotationQueueForce, parseStudioAnnotationQueueQuery,
  parseStudioAnnotationQueueRequest, parseStudioAnnotationQueueReviewRequest, STUDIO_ANNOTATION_QUEUE_LIMITS, STUDIO_ANNOTATION_QUEUE_PROTOCOL,
  StudioProtocolError, type StudioAnnotationQueue
} from "@omega/studio-protocol";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { assertFeedbackRoom, newFeedback, sourceOf, writer } from "../runs/feedback.js";
import { studioRunFeedback } from "../runs/feedback-store.js";
import { listRunItems, runInThreadScope } from "../threads/run-views.js";
import { studioRunProjectScope, studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import { heldByAnother, publicItem, studioAnnotationQueues, type AnnotationQueuePosition, type StoredAnnotationQueue } from "./store.js";

const queues = (context: StudioRouteContext) => studioAnnotationQueues(context.state.devStore);
/** The scope a serve decision gave this caller's run reads; undefined for an unscoped caller. */
const scopeOf = (context: StudioRouteContext) => studioThreadScope(context);
/** Whether the caller's decision carries a scope: the front's empty scope is an explicit unrestricted allow. */
const scoped = (context: StudioRouteContext): boolean => { const scope = scopeOf(context); return scope !== undefined && Object.keys(scope).length > 0; };
/** Whether a run is inside the caller's scope; every route that names a run asks this and nothing else. */
const inScope = (context: StudioRouteContext) => {
  const scope = scopeOf(context);
  return (runId: string) => runInThreadScope(context.state, runId, scope);
};
/** The counts of a queue, or null for a caller scoped to some runs: it is never told how many items it cannot see. */
function shown(context: StudioRouteContext, queue: StoredAnnotationQueue): StudioAnnotationQueue {
  return { ...queue, counts: scopeOf(context) === undefined ? queues(context).counts(queue.id) : null };
}
/** The queue a route names, for this caller: another scope's, an unstamped one and an unknown id answer the same 404. */
function queueOf(context: StudioRouteContext): StoredAnnotationQueue {
  const id = decodePathSegment(context.params.queueId ?? "", "queue id");
  const queue = queues(context).getCovered(id, scopeOf(context));
  if (queue === undefined) throw new StudioProtocolError("queue_not_found", `queue ${id} was not found`, 404);
  return queue;
}
const itemMissing = (id: string) => new StudioProtocolError("item_not_found", `item ${id} was not found in this queue`, 404);

/** The cursor is the position the previous page ended at: base64url JSON [time, position], opaque to callers. */
function encodeCursor(position: AnnotationQueuePosition): string {
  return Buffer.from(JSON.stringify([position.createdAt, position.position])).toString("base64url");
}
function decodeCursor(cursor: string): AnnotationQueuePosition {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isFinite(Date.parse(value[0])) && Number.isSafeInteger(value[1])) {
      return { createdAt: value[0], position: Number(value[1]) };
    }
  } catch { /* falls through to the refusal */ }
  throw invalidAnnotationQueue("$.cursor", "is not a cursor this server gave");
}

async function create(context: StudioRouteContext): Promise<void> {
  const request = parseStudioAnnotationQueueRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const actor = writer(context);
  const queue: StoredAnnotationQueue = {
    protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, id: createId("queue"), name: request.name, description: request.description ?? null,
    instructions: request.instructions ?? null, feedbackKeys: request.feedbackKeys === undefined ? null : [...request.feedbackKeys],
    createdAt: new Date().toISOString(), actor
  };
  // The stamp is the front's decision (a header it cannot validate refuses the request), never the body's.
  if (!queues(context).create(queue, studioThreadStamp(context))) throw new StudioProtocolError("queue_exists", `A queue named ${request.name} already exists.`, 409);
  context.reply.json(201, { protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue: shown(context, queue) });
}

async function list(context: StudioRouteContext): Promise<void> {
  const query = parseStudioAnnotationQueueQuery(context.url.searchParams);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const page = queues(context).page({ limit: query.limit, scope: scopeOf(context), ...(after === undefined ? {} : { after }) });
  context.reply.json(200, {
    protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, items: page.items.map((queue) => shown(context, queue)),
    nextCursor: page.more && page.last !== undefined ? encodeCursor(page.last) : null
  });
}

async function get(context: StudioRouteContext): Promise<void> {
  context.reply.json(200, { protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue: shown(context, queueOf(context)) });
}

async function remove(context: StudioRouteContext): Promise<void> {
  const force = parseStudioAnnotationQueueForce(context.url.searchParams);
  writer(context);
  await drainRequest(context.req);
  const queue = queueOf(context), store = queues(context);
  // Whatever the caller's scope, a queue that still has pending items is not deleted by accident, and a scoped caller never removes
  // an item whose run is outside its scope (pending or done, forced or not): the one fixed refusal says nothing of count or scope.
  const inside = inScope(context);
  if ((!force && store.pending(queue.id) > 0) || (scoped(context) && !store.itemRunIds(queue.id).every(inside))) {
    throw new StudioProtocolError("queue_not_empty", "This queue still has pending items. Review them, or delete the queue with force=true.", 409);
  }
  store.remove(queue.id);
  context.reply.json(200, { protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, id: queue.id, deleted: true });
}

async function addItems(context: StudioRouteContext): Promise<void> {
  const request = parseStudioAnnotationQueueAddRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  writer(context);
  const queue = queueOf(context);
  const result = queues(context).addItems(queue.id, request.runIds, inScope(context), () => createId("queue_item"), new Date().toISOString());
  context.reply.json(200, { protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, added: result.added, skipped: result.skipped });
}

async function listItems(context: StudioRouteContext): Promise<void> {
  const query = parseStudioAnnotationQueueQuery(context.url.searchParams, ["limit", "cursor", "status"]);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const queue = queueOf(context);
  const status = Object.hasOwn(query, "status") ? query.status : undefined;
  const page = queues(context).itemPage(queue.id, { limit: query.limit, ...(status === undefined ? {} : { status }), ...(after === undefined ? {} : { after }) }, inScope(context));
  context.reply.json(200, {
    protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, items: page.items.map(publicItem), nextCursor: page.more && page.last !== undefined ? encodeCursor(page.last) : null
  });
}

async function claim(context: StudioRouteContext): Promise<void> {
  const actor = writer(context);
  const query = parseStudioAnnotationQueueClaimQuery(context.url.searchParams);
  await drainRequest(context.req);
  const queue = queueOf(context);
  // The runs the caller may see, as the run list shows them (a run's tracing project named only inside the caller's projects
  // decision): an item whose run is not among them is skipped, never claimed.
  const summaries = new Map((await listRunItems(context.state, undefined, scopeOf(context), undefined, studioRunProjectScope(context))).map((run) => [run.id, run]));
  const now = new Date();
  const item = queues(context).claim(queue.id, actor, now.toISOString(), new Date(now.getTime() + STUDIO_ANNOTATION_QUEUE_LIMITS.claimMs).toISOString(), (runId) => summaries.has(runId), { skip: query.skip, ...(query.item === undefined ? {} : { item: query.item }) });
  if (item === undefined) {
    if (query.item !== undefined) {
      // One named item: not waiting (done, absent, or outside the caller's runs) is 404; held by another reviewer is 409.
      const named = queues(context).item(queue.id, query.item);
      if (named !== undefined && named.status === "pending" && summaries.has(named.runId) && heldByAnother(named, actor, now.toISOString())) {
        throw new StudioProtocolError("item_claimed", "Another reviewer holds this item right now.", 409);
      }
      throw new StudioProtocolError("item_not_found", `item ${query.item} is not waiting for review in this queue`, 404);
    }
    context.reply.json(204, null); return;
  }
  context.reply.json(200, { protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, item: publicItem(item), run: summaries.get(item.runId)! });
}

async function review(context: StudioRouteContext): Promise<void> {
  const request = parseStudioAnnotationQueueReviewRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const actor = writer(context);
  const queue = queueOf(context), store = queues(context);
  const itemId = decodePathSegment(context.params.itemId ?? "", "item id");
  const visible = inScope(context), source = sourceOf(context);
  const feedback = studioRunFeedback(context.state.devStore);
  const now = new Date().toISOString();
  // One write: the feedback of every item and the item's own state commit together, or none of it does.
  const written = store.atomically(() => {
    const item = store.item(queue.id, itemId);
    if (item === undefined || !visible(item.runId)) throw itemMissing(itemId);
    if (item.status === "done") throw new StudioProtocolError("item_reviewed", "This item was already reviewed.", 409);
    if (heldByAnother(item, actor, now)) throw new StudioProtocolError("item_claimed", "Another reviewer holds this item right now.", 409);
    const saved = request.feedback.map((entry) => {
      assertFeedbackRoom(feedback, item.runId);
      const stored = newFeedback(entry, item.runId, source, actor);
      feedback.save(stored);
      return stored;
    });
    store.markDone(item.id, actor, now, request.note ?? null);
    return saved;
  });
  context.reply.json(200, {
    protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, item: publicItem(store.item(queue.id, itemId)!), feedback: written.map((entry) => ({ ...entry, mine: true }))
  });
}

async function removeItem(context: StudioRouteContext): Promise<void> {
  writer(context);
  await drainRequest(context.req);
  const queue = queueOf(context), store = queues(context);
  const itemId = decodePathSegment(context.params.itemId ?? "", "item id");
  const item = store.item(queue.id, itemId);
  if (item === undefined || !inScope(context)(item.runId)) throw itemMissing(itemId);
  store.removeItem(item.id);
  context.reply.json(200, { protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, id: itemId, deleted: true });
}

// The server applies withStudioWriteReceipts to the writes with the rest of its route table.
export const annotationQueueRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/annotation-queues", group: "api", operationId: "createAnnotationQueue", handle: create },
  { method: "GET", path: "/studio/v1/annotation-queues", group: "api", operationId: "listAnnotationQueues", handle: list },
  { method: "GET", path: "/studio/v1/annotation-queues/{queueId}", group: "api", operationId: "getAnnotationQueue", handle: get },
  { method: "DELETE", path: "/studio/v1/annotation-queues/{queueId}", group: "api", operationId: "deleteAnnotationQueue", handle: remove },
  { method: "POST", path: "/studio/v1/annotation-queues/{queueId}/items", group: "api", operationId: "addAnnotationQueueItems", handle: addItems },
  { method: "GET", path: "/studio/v1/annotation-queues/{queueId}/items", group: "api", operationId: "listAnnotationQueueItems", handle: listItems },
  { method: "POST", path: "/studio/v1/annotation-queues/{queueId}/next", group: "api", operationId: "claimAnnotationQueueItem", handle: claim },
  { method: "POST", path: "/studio/v1/annotation-queues/{queueId}/items/{itemId}/review", group: "api", operationId: "reviewAnnotationQueueItem", handle: review },
  { method: "DELETE", path: "/studio/v1/annotation-queues/{queueId}/items/{itemId}", group: "api", operationId: "removeAnnotationQueueItem", handle: removeItem }
];
