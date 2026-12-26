import { parseStudioBulkCancelRequest, runControlRecord, STUDIO_RECEIPT_HEADER, StudioProtocolError, type RunControlAffected, type RunControlSkipped, type StudioBulkCancelControlResult } from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRouteContext } from "../routes/route.js";
import { threadFromState } from "../threads/run-start.js";
import { listRunItems, readRunView } from "../threads/run-views.js";
import { cancelStudioRunWith } from "./cancel.js";
import { studioReceiptActor, studioRunRecordActor } from "../receipts/receipt-actor.js";
import { cancelAffected, keepRunControl, runScopeRecord, studioRunControlActorOf } from "./run-control.js";

const ended = (status: unknown) => status === "succeeded" || status === "failed" || status === "refused" || status === "cancelled";
/** Validate and resolve the complete selection before the first cancel; cancellation failures are not transactional. */
export async function cancelRuns(context: StudioRouteContext): Promise<void> {
  const { state } = context;
  const raw = await readBody(context.req, state.maxBodyBytes);
  let value: unknown;
  try { value = parseJsonBody(raw); }
  catch { throw new StudioProtocolError("invalid_request", "request body must be valid JSON", 400, { path: "$" }); }
  const body = parseStudioBulkCancelRequest(value);
  // Run control: the actor is the authenticated identity; a body actor is dropped (and logged once).
  if (value !== null && typeof value === "object" && (Object.hasOwn(value, "actor") || Object.hasOwn(value, "by"))) {
    console.warn("run_control_body_actor_ignored", { operationId: "cancelRuns" });
  }
  const actor = studioRunControlActorOf(context), reason = body.reason;
  let ids: readonly string[];
  if ("runIds" in body) ids = body.runIds;
  else {
    threadFromState(state, body.threadId);
    // Only the ids are answered: no run here names a tracing project.
    ids = (await listRunItems(state, body.threadId, undefined, undefined, "none")).filter(run =>
      (body.status !== "running" && run.status === "queued") || (body.status !== "pending" && run.status === "running")).map(run => run.id);
  }
  // In particular, an unknown id after an owned busy id must not partially cancel the batch.
  await Promise.all(ids.map(id => readRunView(state, id, "public", "row")));
  const cancelled: string[] = [], skipped: string[] = [];
  const affected: RunControlAffected[] = [], why: RunControlSkipped[] = [];
  for (const id of ids) {
    const from = (await readRunView(state, id, "public", "row")).status;
    if (ended(from)) { skipped.push(id); why.push({ runId: id, why: from }); continue; }
    try {
      const run = await cancelStudioRunWith(state, id, body.action, undefined, undefined, { stoppedBy: { actor: studioRunRecordActor(studioReceiptActor(context)) } });
      // Each cancelled run keeps its own control and its receipt carries its own record (scope run).
      const at = state.devStore.clock().toISOString();
      const own = runScopeRecord(id, "cancel", actor, reason, at, { status: "applied", affected: [cancelAffected(id, from)] });
      keepRunControl(state, id, own);
      const receipt = await state.controls.receipts.append({ action: "run.cancel", operationId: "cancelRuns",
        summary: "Cancelled the turn", runId: id, threadId: run.threadId, actor: studioReceiptActor(context),
        detail: { status: run.status, control: JSON.parse(JSON.stringify(own)) } });
      context.res.setHeader(STUDIO_RECEIPT_HEADER, receipt.id);
      cancelled.push(id);
      affected.push(cancelAffected(id, from));
    }
    catch (error) {
      // Only a natural terminal race is a skip, not deadlines, append-only refusals or failed rollback.
      const details = error instanceof StudioProtocolError ? error.details : undefined;
      const status = details !== undefined && Object.hasOwn(details, "status") ? details.status : undefined;
      if (error instanceof StudioProtocolError && error.code === "run_not_cancellable" && (status === "succeeded" || status === "failed" || status === "refused" ||
          (error.details?.refusal === "changed" && ended((await readRunView(state, id, "public", "row")).status)))) {
        skipped.push(id);
        why.push({ runId: id, why: typeof status === "string" ? status : (await readRunView(state, id, "public", "row")).status });
      }
      else throw error;
    }
  }
  // The batch's record: scope thread for a thread's runs, else scope run with target "batch" (the ids are in affected and skipped).
  const control = runControlRecord({
    ...("threadId" in body ? { scope: "thread" as const, target: body.threadId } : { scope: "run" as const, target: "batch" }),
    action: "cancel", actor, ...(reason === undefined ? {} : { reason }), at: state.devStore.clock().toISOString(),
    result: { status: cancelled.length > 0 ? "applied" : "noop", affected, skipped: why }
  });
  context.reply.json(200, { cancelled, skipped, control } satisfies StudioBulkCancelControlResult);
}
