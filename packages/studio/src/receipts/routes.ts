// `/studio/v1/receipts`: the audit trail, newest first (one run's, thread's or interrupt's, when asked), and
// `POST /studio/v1/receipts/verify`, which re-reads every stored receipt and checks the hash chain. Verify writes
// nothing and leaves no receipt of its own.

import { reviewerNotesForThread } from "../content-lane/reviewer-notes.js";
import { StudioProtocolError } from "@omega/studio-protocol";
import { drainRequest } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { runInThreadScope } from "../threads/run-views.js";
import { studioThreadScope, threadScopeCovers } from "../threads/thread-stamp.js";

const FILTERS = new Set(["runId", "threadId", "interruptId", "limit"]);

async function listReceipts(context: StudioRouteContext): Promise<void> {
  const { reply, state, url } = context;
  const scope = studioThreadScope(context);
  const unknown = [...url.searchParams.keys()].find((name) => !FILTERS.has(name));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_request", `receipt lists take runId, threadId, interruptId and limit, not ${unknown}`, 400);
  const limitText = url.searchParams.get("limit");
  const limit = limitText === null ? undefined : Number(limitText);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) {
    throw new StudioProtocolError("invalid_request", "limit must be a whole number from 1 to 1000", 400, { field: "limit" });
  }
  const pick = (name: string) => url.searchParams.get(name) ?? undefined;
  const result = await state.controls.receipts.list({
    ...(pick("runId") === undefined ? {} : { runId: pick("runId")! }),
    ...(pick("threadId") === undefined ? {} : { threadId: pick("threadId")! }),
    ...(pick("interruptId") === undefined ? {} : { interruptId: pick("interruptId")! }),
    ...(limit === undefined ? {} : { limit })
  }, scope === undefined ? undefined : receipt => {
    // Admit every structural reference, not user text; omit whole receipts to preserve their hashes.
    if (receipt.runId === null && receipt.threadId === null) return false;
    // A malformed stored detail fails closed under a scope (whole receipt omitted), never the whole list.
    const detail: unknown = receipt.detail;
    if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return false;
    return Object.entries(detail).concat([["runId", receipt.runId], ["threadId", receipt.threadId]]).every(([key, value]) => {
      if (key === "runId" && value === receipt.runId && receipt.operationId === "deleteRun" && receipt.threadId !== null &&
        !state.devStore.threads.linkOf(receipt.runId ?? "")) {
        return threadScopeCovers(state.devStore.threads.get(receipt.threadId)?.metadata, scope);
      }
      if (key === "plan" && value !== null && typeof value === "object" && !Array.isArray(value)) return !Object.hasOwn(value, "runId") ||
        (typeof value.runId === "string" && runInThreadScope(state, value.runId, scope));
      if (!["runId", "threadId", "fromThreadId", "parentRunId", "deletedRunIds", "keptRunIds"].includes(key) || value === null) return true;
      return (Array.isArray(value) ? value : [value]).every(id => typeof id === "string" &&
        (key === "threadId" || key === "fromThreadId" ? threadScopeCovers(state.devStore.threads.get(id)?.metadata, scope) : runInThreadScope(state, id, scope)));
    });
  });
  const receipts = state.calls.contentLane !== "off" ? result.receipts : await Promise.all(result.receipts.map(async (receipt) => {
    const target = receipt.runId !== null ? { runId: receipt.runId, ...(receipt.threadId === null ? {} : { threadId: receipt.threadId }) }
      : receipt.threadId !== null ? { threadId: receipt.threadId } : undefined;
    const notes = target === undefined ? undefined : await reviewerNotesForThread(state, target);
    return notes === undefined ? receipt : { ...receipt, summary: notes.redact(receipt.summary), detail: notes.redact(receipt.detail) };
  }));
  reply.json(200, { ...result, receipts });
}

async function verifyReceipts({ req, reply, state }: StudioRouteContext): Promise<void> {
  await drainRequest(req);
  reply.json(200, await state.controls.receipts.verify());
}

export const receiptRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/receipts", group: "api", operationId: "listReceipts", handle: listReceipts },
  { method: "POST", path: "/studio/v1/receipts/verify", group: "api", operationId: "verifyReceipts", handle: verifyReceipts }
];
