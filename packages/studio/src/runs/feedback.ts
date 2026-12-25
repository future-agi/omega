import { createId } from "@omega/core";
import {
  invalidFeedback, parseStudioRunFeedbackQuery, parseStudioRunFeedbackRequest, STUDIO_LOCAL_ACTOR, STUDIO_RUN_FEEDBACK_LIMITS, STUDIO_RUN_FEEDBACK_PROTOCOL,
  STUDIO_RUN_FEEDBACK_SOURCE_HEADER, StudioProtocolError,
  type StudioRunFeedback, type StudioRunFeedbackRequest
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { existing } from "./evaluations.js";
import { runFeedbackStore } from "./feedback-store.js";

/** A run the feedback can hang on: one with an index row (the stored feedback references it). */
async function target(context: StudioRouteContext) {
  const found = await existing(context);
  if (found.indexed === undefined) throw new StudioProtocolError("not_found", `run ${found.runId} was not found`, 404);
  return { ...found, feedback: runFeedbackStore(found.store) };
}
/**
 * The caller's actor, or undefined under omega serve when the request identifies nobody: no usable x-omega-actor
 * (the receipt actor falls back to "local") or the front's shared "user" label for an id it cannot carry.
 */
export function identifiedActor(context: StudioRouteContext): string | undefined {
  const actor = studioReceiptActor(context);
  return context.state.identity?.mode === "serve" && (actor === STUDIO_LOCAL_ACTOR || actor === "user") ? undefined : actor;
}
/** The caller's actor for a write; 403 actor_required under omega serve when the request names nobody. */
export function writer(context: StudioRouteContext): string {
  const actor = identifiedActor(context);
  if (actor === undefined) throw new StudioProtocolError("actor_required", "Feedback on omega serve needs a signed-in caller this server can name. This request has none.", 403);
  return actor;
}
/** The Studio page labels its own writes "studio"; every other write is "api". "eval" is reserved for a later writer and cannot be claimed. */
export function sourceOf(context: StudioRouteContext): "api" | "studio" {
  const label = context.req.headers[STUDIO_RUN_FEEDBACK_SOURCE_HEADER];
  return label === "studio" ? "studio" : "api";
}
/** The cursor is the position the previous page ended at: base64url JSON [createdAt, position], opaque to callers. */
function encodeCursor(position: { createdAt: string; position: number }): string {
  return Buffer.from(JSON.stringify([position.createdAt, position.position])).toString("base64url");
}
function decodeCursor(cursor: string): { createdAt: string; position: number } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isFinite(Date.parse(value[0])) && Number.isSafeInteger(value[1])) {
      return { createdAt: value[0], position: Number(value[1]) };
    }
  } catch { /* falls through to the refusal */ }
  throw invalidFeedback("$.cursor", "is not a cursor this server gave");
}
/** The refusal when a run holds as many items as one run may. */
export const feedbackFull = () =>
  new StudioProtocolError("feedback_limit", `A run holds at most ${STUDIO_RUN_FEEDBACK_LIMITS.items} feedback items; delete one first.`, 409);
/** A stored item for a validated request, as the add route builds it. */
export function newFeedback(request: StudioRunFeedbackRequest, runId: string, source: "api" | "studio", actor: string): StudioRunFeedback {
  return {
    protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: createId("feedback"), runId, key: request.key, score: request.score ?? null, value: request.value ?? null,
    comment: request.comment ?? null, correction: request.correction ?? null, source, actor, createdAt: new Date().toISOString()
  };
}
async function add(context: StudioRouteContext): Promise<void> {
  const request = parseStudioRunFeedbackRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const actor = writer(context);
  const { runId, feedback } = await target(context);
  const item = newFeedback(request, runId, sourceOf(context), actor);
  const outcome = await feedback.save(item, STUDIO_RUN_FEEDBACK_LIMITS.items);
  if (outcome === "full") throw feedbackFull();
  if (outcome === "gone") throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  context.reply.json(201, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: { ...item, mine: true } });
}
async function list(context: StudioRouteContext): Promise<void> {
  const actor = identifiedActor(context);
  const query = parseStudioRunFeedbackQuery(context.url.searchParams);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const { runId, feedback } = await target(context);
  const page = await feedback.page(runId, { ...(query.key === undefined ? {} : { key: query.key }), limit: query.limit, ...(after === undefined ? {} : { after }) });
  context.reply.json(200, {
    protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: page.items.map((item) => ({ ...item, mine: actor !== undefined && item.actor === actor })),
    nextCursor: page.more && page.last !== undefined ? encodeCursor(page.last) : null
  });
}
async function remove(context: StudioRouteContext): Promise<void> {
  const actor = writer(context);
  const { runId, feedback } = await target(context);
  const id = decodePathSegment(context.params.feedbackId ?? "", "feedback id");
  const item = await feedback.get(runId, id);
  if (item === undefined) throw new StudioProtocolError("not_found", `feedback ${id} was not found on run ${runId}`, 404);
  if (item.actor !== actor) throw new StudioProtocolError("feedback_not_owned", "Only the person who left this feedback can delete it.", 403);
  await feedback.remove(runId, id);
  context.reply.json(200, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id, runId, deleted: true });
}
// The server applies withStudioWriteReceipts to the two writes with the rest of its route table.
export const runFeedbackRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/feedback", group: "api", operationId: "addRunFeedback", handle: add },
  { method: "GET", path: "/studio/v1/runs/{runId}/feedback", group: "api", operationId: "listRunFeedback", handle: list },
  { method: "DELETE", path: "/studio/v1/runs/{runId}/feedback/{feedbackId}", group: "api", operationId: "deleteRunFeedback", handle: remove }
];
