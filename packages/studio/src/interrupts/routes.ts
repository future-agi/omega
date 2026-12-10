// `/studio/v1/interrupts`: the waiting list across runs, one interrupt, a decision on it, and the interrupt
// stream. A decision honours `Idempotency-Key` (a replay answers with the same receipt and decides nothing
// again) and waits for the run to stop executing (200) unless `Prefer: respond-async` asks for 202 once the
// run has taken it. Every answer to a decision names its receipt in the `studio-receipt-id` header.

import { readInterruptView } from "./read-view.js";
import { createHash } from "node:crypto";
import { canonicalJson, type JsonValue } from "@omega/core";
import {
  isJsonObject, parseStudioInterruptResolveRequest, parseStudioInterruptsResolveRequest, STUDIO_INTERRUPT_STATUSES, STUDIO_RECEIPT_HEADER, StudioProtocolError,
  type StudioInterrupt, type StudioInterruptEvent, type StudioInterruptList, type StudioInterruptResolveRequest, type StudioStreamReplayed
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import type { StudioWriteReservation } from "../idempotency/write-keys.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { StudioSseWriter } from "../stream/sse-writer.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { clientGone, joinStudioRun } from "../threads/run-join.js";
import { prefersAsync } from "../threads/run-start.js";
import { readRunView, runInThreadScope, runInThreadScopeOnSeam } from "../threads/run-views.js";
import { studioThreadScope, threadScopeCovers } from "../threads/thread-stamp.js";
import { studioServerAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { INTERRUPT_EVENTS_PAGE, type PostgresStudioInterruptStore, type StoredInterruptEvent } from "../runs/postgres-interrupts.js";
import { publicInterruptStatus, type StudioInterruptRow } from "./interrupt-store.js";
import type { StudioDecisionOutcome, StudioDispatchDecision } from "./decisions.js";
import { StudioReviewerNotes, reviewerNotesForRun, withReviewerNotesRead } from "../content-lane/reviewer-notes.js";
import { withholdDecisionNotes, withholdReceiptNotes } from "../content-lane/review-decision-view.js";
import { checkMaskedRoute } from "../runs/run-masks.js";

const interruptIdOf = (context: StudioRouteContext) => decodePathSegment(context.params.interruptId ?? "", "interrupt id");
const LIST_PARAMS = new Set(["status", "runId", "threadId"]);
/** Events this close together go out as one write (one HTTP chunk; see StudioSseWriter.events). */
const COALESCE_MS = 20;

/** How often an open interrupt stream on a run store URL reads the shared events other servers wrote. */
export const INTERRUPT_STREAM_POLL_MS = 250;

/**
 * The shared interrupt rows (a run store URL, Postgres), or undefined for the SQLite rows. A run store that keeps no
 * shared interrupt rows cannot serve these routes: they answer 501 before reading anything.
 */
export function sharedRows(context: StudioRouteContext): PostgresStudioInterruptStore | undefined {
  const { state } = context;
  if (!state.devStore.runStoreExternal) return undefined;
  if (state.controls.interrupts.external === undefined) throw new StudioProtocolError("storage_unavailable", "this run store keeps no interrupt rows", 501);
  return state.controls.interrupts.external;
}

async function listInterrupts(context: StudioRouteContext): Promise<void> {
  const shared = sharedRows(context);
  const { reply, state, url } = context;
  const unknown = [...url.searchParams.keys()].find((name) => !LIST_PARAMS.has(name));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_request", `interrupt lists take status, runId and threadId, not ${unknown}`, 400);
  const status = url.searchParams.get("status") ?? "pending";
  if (status !== "all" && !(STUDIO_INTERRUPT_STATUSES as readonly string[]).includes(status)) {
    throw new StudioProtocolError("invalid_request", `status must be one of ${STUDIO_INTERRUPT_STATUSES.join(", ")} or all`, 400, { field: "status" });
  }
  const runId = url.searchParams.get("runId");
  const threadId = url.searchParams.get("threadId");
  if (shared !== undefined) {
    const scope = studioThreadScope(context);
    const { interrupts } = state.controls;
    await state.controls.recover(); // A peer omega dev killed while its call waited leaves nothing pending that waits for no one.
    await interrupts.syncAll();
    const lastEventSeq = await shared.lastEventSeq();
    const lastEventId = lastEventSeq === 0 ? null : String(lastEventSeq);
    const filtered = await sharedInterruptList(context, await shared.list(), scope, { status, runId, threadId });
    reply.json(200, { ...filtered, lastEventId } satisfies StudioInterruptList);
    return;
  }
  const { interrupts: all, lastEventSeq } = await interruptsInScope(context);
  const lastEventId = lastEventSeq === 0 ? null : String(lastEventSeq);
  // The pending count covers all rows in the caller's thread scope, independent of list filters.
  const list: StudioInterruptList = {
    interrupts: all.filter((item) =>
      (status === "all" || item.status === status) &&
      (runId === null || item.runId === runId) &&
      (threadId === null || item.threadId === threadId)
    ),
    pending: all.filter((item) => item.status === "pending").length,
    lastEventId
  };
  const projected = state.calls.contentLane !== "off" ? list.interrupts
    : await Promise.all(list.interrupts.map((interrupt) => readInterruptView(state, interrupt)));
  reply.json(200, { ...list, interrupts: projected });
}

/** Every interrupt in the caller's scope as clients see them, oldest first, and the stream position read before them (listApprovals too). */
export async function interruptsInScope(context: StudioRouteContext, skipMasked = false): Promise<{ readonly interrupts: StudioInterrupt[]; readonly lastEventSeq: number }> {
  const shared = sharedRows(context);
  const { state } = context, scope = studioThreadScope(context);
  const { interrupts } = state.controls;
  await state.controls.recover(); // A peer omega dev killed while its call waited leaves nothing pending that waits for no one.
  await interrupts.syncAll();
  const lastEventSeq = shared === undefined ? interrupts.store.lastEventSeq() : await shared.lastEventSeq();
  const all = shared === undefined ? interrupts.store.list().filter((row) => runInThreadScope(state, row.runId, scope)).map((row) => interrupts.view(row))
    : await viewsInScope(context, await shared.list(), scope, skipMasked);
  return { interrupts: all, lastEventSeq };
}

/** The rows of a run store URL that are in the caller's scope, as clients see them. */
async function viewsInScope(context: StudioRouteContext, rows: readonly StudioInterruptRow[], scope: Readonly<Record<string, string>> | undefined, skipMasked = false) {
  const views = [];
  for (const row of rows) {
    if (!await runInThreadScopeOnSeam(context.state, row.runId, scope)) continue;
    // A row of a run executed under another mask scope refuses the list (runs/run-masks.ts); the approvals list (skipMasked) leaves it out.
    try { await context.state.masks?.checkRun(row.runId, context.state.reads.registry.active.has(row.runId)); } catch (error) { if (skipMasked) continue; throw error; }
    views.push(await context.state.controls.interrupts.viewRow(row));
  }
  return views;
}

/** One interrupt as clients see it, synced with its run first (an unknown id syncs every run); undefined when no row has the id. */
export async function interruptOf(context: StudioRouteContext, id: string): Promise<StudioInterrupt | undefined> {
  const shared = sharedRows(context);
  const { interrupts } = context.state.controls;
  let row = shared === undefined ? interrupts.store.get(id) : await shared.get(id);
  if (row !== undefined) await interrupts.syncRun(row.runId); else await interrupts.syncAll(true);
  row = shared === undefined ? interrupts.store.get(id) : await shared.get(id);
  return row === undefined ? undefined : shared === undefined ? interrupts.view(row) : await interrupts.viewRow(row);
}

async function getInterrupt(context: StudioRouteContext): Promise<void> {
  const interrupt = await interruptOf(context, interruptIdOf(context));
  if (interrupt === undefined) throw new StudioProtocolError("interrupt_not_found", `No interrupt has the id ${JSON.stringify(interruptIdOf(context))}`, 404);
  context.reply.json(200, context.state.calls.contentLane !== "off" ? interrupt : await readInterruptView(context.state, interrupt));
}

async function resolveInterrupt(context: StudioRouteContext, batch = false, route?: StudioDecisionRoute): Promise<void> {
  const shared = sharedRows(context);
  const { req, reply, state } = context;
  const id = batch ? "" : interruptIdOf(context);
  const body = parseJsonBody(await readBody(req, state.maxBodyBytes)) as JsonValue;
  // An Idempotency-Key replay answers with the stored answer and receipt id, and decides nothing again (reserveDecision).
  const reservation = await reserveDecision(context, body, route, id);
  if (reservation === "replayed") return;
  try {
    const { interrupts, decisions } = state.controls;
    const actor = studioReceiptActor(context);
    const user = studioServerAuthUser(context);
    const many = batch ? parseStudioInterruptsResolveRequest(body) : undefined;
    // A batch names its interrupts in the body: each one's run is checked before anything is decided (runs/run-masks.ts).
    if (many !== undefined && state.masks !== undefined) {
      for (const resolution of many.resolutions) await checkMaskedRoute(state, "POST", "resolveInterrupts", { interruptId: encodeURIComponent(resolution.interruptId) });
    }
    // Another decision route (decideApproval) reads its own body, and answers the same decision taken again without deciding.
    const asked = many !== undefined ? undefined : route === undefined ? { request: parseStudioInterruptResolveRequest(body) } : await route.request(context, id, body, actor, user);
    if (asked !== undefined && !("request" in asked)) { answerUndecided(context, reservation, asked); return; }
    // The decision carries the request's context: its serve user, and the asking run's policy for an asked run (admitRunAction).
    const outcomes = many !== undefined ? await decisions.resolveMany(state, many, actor, context) : await (async () => {
      if (route === undefined && (shared === undefined ? interrupts.store.get(id) : await shared.get(id)) === undefined) await interrupts.syncAll(true);
      return [await decisions.resolve(state, id, asked!.request, actor, dispatchDecisionOf(context, actor, body), context)];
    })();
    const outcome = outcomes[0]!;
    const receiptId = outcome.receipt.id;
    const background = prefersAsync(req);
    // DI-7: a deployment-scoped dispatch decision may reach a run its holder did not start, so its success answer
    // (including replay) carries only the inbox list's metadata, the decision's status and the receipt id.
    const scoped = !batch && actor.startsWith("dispatch:") && req.headers["x-omega-dispatch-scope"] === "deployment";
    const readAnswer = async (): Promise<{ status: number; sent: JsonValue; stored: JsonValue }> => {
      if (!background) {
        await outcome.execution.completed.catch(() => undefined);
        await joinStudioRun(state, outcome.runId, clientGone(context.res));
      }
      const status = background ? 202 : 200;
      const { id: interruptId, runId, nodeId, kind, createdAt, status: decided } = outcome.interrupt;
      const raw = batch ? { receipts: outcomes.map((item) => item.receipt) }
        : scoped ? { interrupt: { id: interruptId, runId, nodeId, kind, createdAt, status: decided }, receipt: { id: receiptId } }
        : { interrupt: outcome.interrupt, receipt: outcome.receipt, run: await readRunView(state, outcome.runId) };
      // decideApproval answers its record (and stores it for a replay as `stored`); a deployment-scoped dispatch decision keeps the metadata answer above.
      if (route !== undefined && !batch && !scoped) {
        const routed = await route.answer(context, outcome);
        return { status, sent: routed.sent, stored: routed.stored };
      }
      const projected = raw as unknown as JsonValue;
      const masked = state.calls.contentLane !== "off" || scoped ? projected : await redactResolveReplay(state, projected);
      return { status, sent: masked, stored: masked };
    };
    const answer = await withReviewerNotesRead(state, readAnswer).catch((error: unknown) => {
      // The decision and its receipt are already recorded. Keep the run-view error and replay it with the receipt
      // instead of abandoning the key and sending a retry through decision admission again.
      const failure = error instanceof StudioProtocolError ? error
        : new StudioProtocolError("run_failed", error instanceof Error ? error.message : String(error), 500);
      const { error: viewError } = failure.toJSON();
      const failed = { error: { ...viewError, details: { ...viewError.details, receiptId } } };
      return { status: failure.status, sent: failed, stored: failed };
    });
    if (reservation !== undefined) state.controls.keys.complete(reservation, answer.status, JSON.stringify(answer.stored), receiptId);
    // A scoped answer holds no run view, so the front is told which run carries on (a decision with a state update) by header.
    const carried = answer.status < 400 && scoped && outcome.runId !== outcome.interrupt.runId ? { "x-omega-carried-on-run": outcome.runId } : {};
    reply.json(answer.status, answer.sent, { [STUDIO_RECEIPT_HEADER]: receiptId, ...carried });
  } catch (error) {
    if (reservation !== undefined) state.controls.keys.abandon(reservation);
    // Another decision won the race: decideApproval answers as it does once that one is stored (the same decision, or a 409).
    if (route !== undefined && error instanceof StudioProtocolError && error.code === "interrupt_already_resolved") {
      const asked = await route.request(context, id, body, studioReceiptActor(context), studioServerAuthUser(context));
      if (!("request" in asked)) { answerUndecided(context, undefined, asked); return; }
    }
    throw error;
  }
}

async function redactResolveReplay(state: StudioRouteContext["state"], answer: JsonValue): Promise<JsonValue> {
  if (!isJsonObject(answer)) return answer;
  const notes = new StudioReviewerNotes();
  const decision = (value: JsonValue, original?: JsonValue): JsonValue => {
    if (!isJsonObject(value)) return value;
    const masked = withholdDecisionNotes(value, original);
    if (masked !== value) notes.readDecision(value);
    return masked;
  };
  const maskOf = async (value: JsonValue | undefined) => {
    const runId = isJsonObject(value) && typeof value.runId === "string" ? value.runId : undefined;
    return runId === undefined ? undefined : reviewerNotesForRun(state, runId);
  };
  const receipt = async (value: JsonValue, original?: JsonValue): Promise<JsonValue> => {
    if (!isJsonObject(value) || !Object.hasOwn(value, "action") || value.action !== "interrupt.resolve") return value;
    const detail = Object.hasOwn(value, "detail") ? value.detail : undefined;
    if (!isJsonObject(detail)) return value;
    // A receipt sealed with capture off already lists edited keys only. Its markers are not argument values.
    const reviewed = Object.hasOwn(detail, "editsWithheld") && detail.editsWithheld === true ? undefined : original;
    const masked = withholdReceiptNotes({ action: "interrupt.resolve", detail }, reviewed);
    if (masked.detail !== detail) notes.readDecision(detail);
    const threadNotes = await maskOf(value);
    return { ...value, detail: threadNotes?.redact(masked.detail) ?? masked.detail,
      ...(typeof value.summary === "string" && threadNotes !== undefined ? { summary: threadNotes.redact(value.summary) } : {}) };
  };
  const interrupt = Object.hasOwn(answer, "interrupt") ? answer.interrupt : undefined;
  const original = isJsonObject(interrupt) && Object.hasOwn(interrupt, "input") ? interrupt.input : undefined;
  const receipts = Object.hasOwn(answer, "receipts") ? answer.receipts : undefined;
  const interruptMask = await maskOf(interrupt);
  const projected = isJsonObject(interrupt) && Object.hasOwn(interrupt, "resolution")
    ? { ...interrupt, resolution: decision(interrupt.resolution!, original) } : interrupt;
  const keptReceipt = Object.hasOwn(answer, "receipt") ? await receipt(answer.receipt!, original) : undefined;
  const keptReceipts = Array.isArray(receipts) ? await Promise.all(receipts.map((item) => receipt(item))) : undefined;
  const run = Object.hasOwn(answer, "run") ? answer.run : undefined;
  const runMask = isJsonObject(run) && typeof run.id === "string" ? await reviewerNotesForRun(state, run.id) : interruptMask;
  return {
    ...answer,
    ...(isJsonObject(projected)
      ? { interrupt: interruptMask?.redact(notes.redact(projected)) ?? notes.redact(projected) } : {}),
    ...(keptReceipt === undefined ? {} : { receipt: keptReceipt }),
    ...(keptReceipts === undefined ? {} : { receipts: keptReceipts }),
    ...(run === undefined ? {} : { run: runMask?.redact(notes.redact(run)) ?? notes.redact(run) })
  };
}

function streamInterrupts(context: StudioRouteContext): void | Promise<void> {
  return streamInterruptsAs(context);
}

/**
 * The interrupt stream, each event framed by `alias` when one is given (the approvals stream frames them as approval.* events,
 * with the same ids, so a Last-Event-ID from either stream resumes the other).
 */
export function streamInterruptsAs(context: StudioRouteContext, alias?: StudioInterruptEventAlias, skipMasked = false, extra?: StudioStreamExtra): void | Promise<void> {
  const shared = sharedRows(context);
  if (shared !== undefined) return streamSharedInterrupts(context, shared, alias, skipMasked, extra);
  const { req, reply, state } = context;
  // The same run scope as listInterrupts, checked per event against current stamps; out-of-scope events are skipped.
  const scope = studioThreadScope(context);
  const visible = (event: StudioInterruptEvent) => event.kind === "interrupt.withdrawn" && event.interrupt.threadId !== null
    ? threadScopeCovers(state.devStore.threads.get(event.interrupt.threadId)?.metadata, scope)
    : runInThreadScope(state, event.interrupt.runId, scope);
  const header = req.headers["last-event-id"];
  const text = typeof header === "string" ? header.trim() : "";
  const after = /^\d{1,15}$/.test(text) ? Number(text) : 0;
  const { interrupts } = state.controls;
  const writer = new StudioSseWriter(reply.stream(), state.heartbeatMs, state.streams);
  if (!writer.start()) return;
  const dropExtra = extra?.(writer);
  if (dropExtra !== undefined) writer.onEnd(dropExtra);
  const link = (runId: string) => {
    const found = state.devStore.threads.linkOf(runId);
    return { threadId: found?.threadId ?? null, entryId: found?.entryId ?? null };
  };
  // Replay and subscribe in one synchronous step: no event can fall between them. Events that happen within
  // COALESCE_MS go out in one write, and the replay with its `studio.replayed` too.
  let last = after;
  type Seen = { readonly seq: number; readonly event: StudioInterruptEvent };
  // Read and register atomically on SQLite. An alias or the capture-off lane serializes its async batches after registration.
  let queue: Promise<void> = Promise.resolve();
  const send = (items: readonly Seen[], tail: readonly StudioSseFrame[] = []) => {
    if (alias === undefined && state.calls.contentLane !== "off") {
      writer.events([...items.map(({ seq, event }) => interruptFrame(seq, event)), ...tail]);
      return;
    }
    queue = queue.then(async () => {
      if (writer.closed) return;
      if (alias !== undefined) {
        const out: StudioSseFrame[] = [];
        for (const { seq, event } of items) out.push({ id: String(seq), ...await alias(event) });
        writer.events([...out, ...tail]);
        return;
      }
      await withReviewerNotesRead(state, async () => {
        if (writer.closed) return;
        const out = await Promise.all(items.map(async ({ seq, event }) =>
          interruptFrame(seq, { ...event, interrupt: await readInterruptView(state, event.interrupt) })));
        writer.events([...out, ...tail]);
      });
    }).catch(() => { writer.end(); });
  };
  const stored = interrupts.store.eventsAfter(after, link).flatMap(({ seq, event }) => { last = seq; return visible(event) ? [{ seq, event }] : []; });
  let batch: Seen[] = [];
  const stop = interrupts.subscribe((seq, event) => {
    if (seq <= last) return;
    last = seq;
    if (!visible(event)) return;
    if (batch.length === 0) setTimeout(() => { const out = batch; batch = []; send(out); }, COALESCE_MS);
    batch.push({ seq, event });
  });
  const unwatch = state.controls.watch();
  writer.onEnd(() => { stop(); unwatch(); });
  const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId: null, threadId: null, lastEventId: last === 0 ? null : String(last) };
  send(stored, [{ id: undefined, kind: replayed.kind, data: { ...replayed } }]);
}

/**
 * The stream on a run store URL: the events are the shared rows' (every server's), replayed after the caller's last event id
 * and then read again at INTERRUPT_STREAM_POLL_MS, so what another server raises or decides reaches this stream within that
 * interval. Event ids are the shared sequence, so a reconnect on any server resumes where the last one stopped.
 */
async function streamSharedInterrupts(context: StudioRouteContext, shared: PostgresStudioInterruptStore, alias?: StudioInterruptEventAlias, skipMasked = false, extra?: StudioStreamExtra): Promise<void> {
  const { req, reply, state } = context;
  const scope = studioThreadScope(context);
  const header = req.headers["last-event-id"];
  const text = typeof header === "string" ? header.trim() : "";
  const after = /^\d{1,15}$/.test(text) ? Number(text) : 0;
  const writer = new StudioSseWriter(reply.stream(), state.heartbeatMs, state.streams);
  if (!writer.start()) return;
  const dropExtra = extra?.(writer);
  if (dropExtra !== undefined) writer.onEnd(dropExtra);
  const frame = async (seq: number, event: StudioInterruptEvent): Promise<StudioSseFrame> =>
    alias === undefined ? interruptFrame(seq, event) : { id: String(seq), ...await alias(event) };
  let last = after;
  // The same run scope as listInterrupts, checked per event against current stamps; out-of-scope events are skipped.
  const visible = async (event: StudioInterruptEvent): Promise<boolean> => event.kind === "interrupt.withdrawn" && event.interrupt.threadId !== null
    ? threadScopeCovers((await state.devStore.records.threads.get(event.interrupt.threadId))?.metadata, scope)
    : await runInThreadScopeOnSeam(state, event.interrupt.runId, scope);
  const read = (): Promise<StudioSseFrame[]> => withReviewerNotesRead(state, async () => {
    const out: StudioSseFrame[] = [];
    for (;;) {
      const page: StoredInterruptEvent[] = await shared.eventsAfter(last, INTERRUPT_EVENTS_PAGE);
      for (const stored of page) {
        // A row of a run executed under another mask scope ends the stream, unsent (runs/run-masks.ts), before the cursor moves past it.
        // With skipMasked (the approvals stream) a refused row is passed over instead: the cursor moves past it and the stream stays open.
        try { await state.masks?.checkRun(stored.row.runId, state.reads.registry.active.has(stored.row.runId)); } catch (error) {
          if (skipMasked && error instanceof StudioProtocolError && error.code === "storage_unavailable" && error.status === 409) { last = stored.seq; continue; }
          throw error;
        }
        last = stored.seq;
        const link = await state.devStore.records.threads.linkOf(stored.row.runId);
        const event: StudioInterruptEvent = {
          kind: stored.kind, at: stored.at,
          interrupt: state.controls.interrupts.view(stored.row, () => ({ threadId: link?.threadId ?? null, entryId: link?.entryId ?? null }))
        };
        if (await visible(event)) {
          const projected = alias === undefined && state.calls.contentLane === "off"
            ? { ...event, interrupt: await readInterruptView(state, event.interrupt) }
            : event;
          out.push(await frame(stored.seq, projected));
        }
      }
      if (page.length < INTERRUPT_EVENTS_PAGE) return out;
    }
  });
  let ended = false, reading = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const unwatch = state.controls.watch();
  writer.onEnd(() => { ended = true; if (timer !== undefined) clearInterval(timer); unwatch(); });
  // A refusal ends the stream with one error event (no row of that run is sent); any other failure is the stream's error as before.
  const refusedWith = (error: unknown): boolean => {
    if (!(error instanceof StudioProtocolError) || error.code !== "storage_unavailable" || error.status !== 409) return false;
    if (!ended) { ended = true; if (timer !== undefined) clearInterval(timer); writer.event(undefined, "error", { code: error.code, message: error.message }); writer.end(); }
    return true;
  };
  try {
    const stored = await read();
    const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId: null, threadId: null, lastEventId: last === 0 ? null : String(last) };
    if (!ended) writer.events([...stored, { id: undefined, kind: replayed.kind, data: { ...replayed } }]);
  } catch (error) {
    if (refusedWith(error)) { unwatch(); return; }
    ended = true; unwatch(); throw error;
  }
  if (ended) return;
  timer = setInterval(() => {
    if (reading || ended) return;
    reading = true;
    void read().then((events) => { if (!ended && events.length > 0) writer.events(events); }).catch((error: unknown) => { refusedWith(error); }).finally(() => { reading = false; });
  }, INTERRUPT_STREAM_POLL_MS);
  timer.unref();
}

/** Select shared rows using metadata before checking whether their payloads can be shown. */
async function sharedInterruptList(
  context: StudioRouteContext, rows: readonly StudioInterruptRow[], scope: Readonly<Record<string, string>> | undefined,
  filter: { status: string; runId: string | null; threadId: string | null }
): Promise<Pick<StudioInterruptList, "interrupts" | "pending">> {
  const { state } = context;
  const interrupts: StudioInterrupt[] = [];
  let pending = 0;
  for (const row of rows) {
    if (!await runInThreadScopeOnSeam(state, row.runId, scope)) continue;
    const status = publicInterruptStatus(row);
    if (status === "pending") pending += 1;
    if ((filter.status !== "all" && filter.status !== status) || (filter.runId !== null && filter.runId !== row.runId)) continue;
    const deletedLink = row.status === "withdrawn" && Object.hasOwn(row, "deletedLink") ? row.deletedLink : undefined;
    const link = deletedLink ?? await state.devStore.records.threads.linkOf(row.runId);
    if (filter.threadId !== null && filter.threadId !== link?.threadId) continue;
    // A selected row from another mask scope still refuses the list (runs/run-masks.ts).
    await state.masks?.checkRun(row.runId, state.reads.registry.active.has(row.runId));
    const view = state.controls.interrupts.view(row, () => ({ threadId: link?.threadId ?? null, entryId: link?.entryId ?? null }));
    interrupts.push(state.calls.contentLane !== "off" ? view : await readInterruptView(state, view));
  }
  return { interrupts, pending };
}

export const interruptRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/interrupts", group: "api", operationId: "listInterrupts", handle: listInterrupts },
  { method: "GET", path: "/studio/v1/interrupts/stream", group: "api", operationId: "streamInterrupts", handle: streamInterrupts },
  { method: "GET", path: "/studio/v1/interrupts/{interruptId}", group: "api", operationId: "getInterrupt", handle: getInterrupt },
  { method: "POST", path: "/studio/v1/interrupts/{interruptId}/resolve", group: "api", operationId: "resolveInterrupt", handle: resolveInterrupt },
  { method: "POST", path: "/studio/v1/interrupts/resolve", group: "api", operationId: "resolveInterrupts", handle: (context) => resolveInterrupt(context, true) }
];

// Shared with the approvals routes (approvals/routes.ts), a view over the same rows: they read them through interruptsInScope
// and interruptOf, decide through resolveInterruptAs, and stream through streamInterruptsAs.

type StudioSseFrame = { readonly id: string | undefined; readonly kind: string; readonly data: JsonValue };
const interruptFrame = (seq: number, event: StudioInterruptEvent): StudioSseFrame => ({ id: String(seq), kind: event.kind, data: event as unknown as JsonValue });

/** Frames another source adds to an open interrupt stream: called once the stream has started, with its writer; returns what stops it. */
export type StudioStreamExtra = (writer: StudioSseWriter) => (() => void) | undefined;

/** How another stream frames an interrupt event (its kind and data); the id stays the interrupt stream's. */
export type StudioInterruptEventAlias = (event: StudioInterruptEvent) => Promise<{ readonly kind: string; readonly data: JsonValue }>;

/** A decision route other than resolveInterrupt (decideApproval): it reads its own body and shapes its own answer; the rest is resolveInterrupt's. */
export interface StudioDecisionRoute {
  /** Refusals taken before an Idempotency-Key replay is answered (an unknown id, a caller who may not decide); throws to refuse. */
  precheck?(context: StudioRouteContext, id: string, actor: string, user: ServeAuthUser | undefined): Promise<void>;
  /** The resolve request the body asks for, or an answer that decides nothing (the same decision taken again). */
  request(context: StudioRouteContext, id: string, body: JsonValue, actor: string, user: ServeAuthUser | undefined):
    Promise<{ readonly request: StudioInterruptResolveRequest } | StudioUndecidedAnswer>;
  /** The answer to a decision taken (200, or 202 with Prefer: respond-async): as sent, and as stored for an Idempotency-Key replay. */
  answer(context: StudioRouteContext, outcome: StudioDecisionOutcome): Promise<{ readonly sent: JsonValue; readonly stored: JsonValue }>;
}

/** An answer that decides nothing: as sent, as stored for an Idempotency-Key replay, and the receipt it names. */
export interface StudioUndecidedAnswer { readonly answer: JsonValue; readonly stored: JsonValue; readonly receiptId: string | null }

/** One interrupt's decision through `route`, with resolveInterrupt's Idempotency-Key, dispatch receipt, run wait and receipt header. */
export function resolveInterruptAs(context: StudioRouteContext, route: StudioDecisionRoute): Promise<void> {
  return resolveInterrupt(context, false, route);
}

/**
 * `Idempotency-Key`: the reservation (undefined without a key), or `replayed` once a replay was answered with the stored answer and
 * receipt id. A decision route's precheck (an unknown id, a caller who may not decide) refuses first, so a refused caller is never replayed.
 */
async function reserveDecision(context: StudioRouteContext, body: JsonValue, route: StudioDecisionRoute | undefined, id: string): Promise<StudioWriteReservation | undefined | "replayed"> {
  if (route?.precheck !== undefined) await route.precheck(context, id, studioReceiptActor(context), studioServerAuthUser(context));
  const { req, reply, state, url } = context;
  const key = idempotencyKeyOf(req.headers);
  if (key === undefined) return undefined;
  const begun = state.controls.keys.begin(key, idempotencyFingerprint("POST", url.pathname, body));
  if (begun.kind !== "replay") return begun.reservation;
  // The cached answer may have been written on the local lane, before this server opened the store.
  const answer = route === undefined && state.calls.contentLane === "off"
    ? await withReviewerNotesRead(state, () => redactResolveReplay(state, begun.body))
    : begun.body;
  reply.json(begun.status, answer, { "idempotent-replayed": "true", ...(begun.receiptId === null ? {} : { [STUDIO_RECEIPT_HEADER]: begun.receiptId }) });
  return "replayed";
}

/** A decision route's answer that decides nothing (the same decision again): 200, stored for an Idempotency-Key replay. */
function answerUndecided(context: StudioRouteContext, reservation: StudioWriteReservation | undefined, asked: StudioUndecidedAnswer): void {
  if (reservation !== undefined) context.state.controls.keys.complete(reservation, 200, JSON.stringify(asked.stored), asked.receiptId);
  context.reply.json(200, asked.answer, asked.receiptId === null ? {} : { [STUDIO_RECEIPT_HEADER]: asked.receiptId });
}

/**
 * A dispatch decision is receipted by its canonical body hash (the credential's bh), not its raw content, and by the deployment
 * scope the front verified (DI-7; the front strips this header from every proxied request). Undefined for every other actor.
 */
function dispatchDecisionOf(context: StudioRouteContext, actor: string, body: JsonValue): StudioDispatchDecision | undefined {
  if (!actor.startsWith("dispatch:")) return undefined;
  return { bodyHash: createHash("sha256").update(canonicalJson(body)).digest("base64url"),
    ...(context.req.headers["x-omega-dispatch-scope"] === "deployment" ? { scope: "deployment" as const } : {}) };
}
