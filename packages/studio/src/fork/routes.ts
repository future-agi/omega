// `POST /studio/v1/runs/{runId}/fork`, `POST /studio/v1/threads/{threadId}/copy` and `POST /studio/v1/threads/import`: one route module. A fork or
// replay starts a NEW run on the parent's thread (fork-plan.ts plans it; run-execution.ts runs it as a new run seeded
// with what it inherits). `?dryRun=1` answers the plan only: nothing is created and no receipt written, which is why
// this route writes its own receipt (receipts/write-receipts.ts leaves it alone). It keeps its own Idempotency-Key, as
// a run start does: a replayed key answers with the same new run and starts none. The new run's link, its lineage and
// its key are written at its first event, before anyone can see it.

import { studioPresetDecisions } from "../presets/decision.js";
import { createHash } from "node:crypto";
import { canonicalJson, type JsonValue } from "@omega/core";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import {
  parseStudioForkRequest, STUDIO_RECEIPT_HEADER, StudioProtocolError, type StudioForkPlan, type StudioForkResult
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { keepReplicaIncarnation, startStudioExecution } from "../run-execution.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { busyRunsOf, threadBusyRefusal, waitingRunsOf } from "../runs/multitask.js";
import { withStudioAskHandleBinding } from "../runs/ask-handle-scope.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { prefersAsync, threadFromState, withoutReadDecision } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { readRunView } from "../threads/run-views.js";
import { studioThreadScope } from "../threads/thread-stamp.js";
import { graphChangeActor, planStudioFork } from "./fork-plan.js";
import { copyStudioThread } from "./thread-copy.js";
import { importStudioThread } from "./thread-import.js";
import { seedStudioThread } from "./thread-seed.js";
import { replayRequest, updateThreadStateDecided } from "./thread-state-read.js";
import { studioServerAuthUser, withStudioServerAuthUser } from "../receipts/auth-user.js";
import { requestForCaller, signedInBy } from "../receipts/run-caller.js";

async function forkRun(context: StudioRouteContext): Promise<void> {
  const { req, reply, state, url } = context;
  const external = state.devStore.runStoreExternal;
  // A run store without fork records (a store assembled by hand) cannot write a fork's link and lineage together: it refuses, as every fork once did.
  if (external && state.devStore.forkRecords === undefined) throw new StudioProtocolError("storage_unavailable", "fork is not yet supported with --run-store-url", 501);
  // With a run store URL the key is kept in the run store; otherwise in the local file.
  const keys = external ? state.devStore.records.idempotency : state.devStore.idempotency;
  const runId = decodePathSegment(context.params.runId ?? "", "run id");
  const body = parseJsonBody(await readBody(req, state.maxBodyBytes)) as JsonValue;
  state.controls.deploymentStop.assertRunning();
  const request = parseStudioForkRequest(body);
  const dryRun = url.searchParams.get("dryRun") === "1" || url.searchParams.get("dryRun") === "true";
  const key = dryRun ? undefined : idempotencyKeyOf(req.headers);
  const background = prefersAsync(req);
  if (key !== undefined) {
    const begun = await keys.begin(key, idempotencyFingerprint("POST", url.pathname, body));
    if (begun.kind === "replay") {
      context.res.setHeader("idempotent-replayed", "true");
      const run = await readRunView(state, begun.resourceId);
      const receipt = await state.controls.receipts.latest((item) => item.runId === run.id && item.operationId === "forkRun");
      const plan = planOfReceipt(receipt?.detail.plan);
      if (receipt === undefined || plan === undefined) {
        throw new StudioProtocolError("idempotency_in_flight", "The fork this Idempotency-Key started has not answered yet; ask again in a moment.", 409);
      }
      reply.json(background ? 202 : 201, { run, plan } satisfies StudioForkResult, { [STUDIO_RECEIPT_HEADER]: receipt.id });
      return;
    }
  }
  let newRunId: string | undefined;
  let release: (() => void) | undefined;
  try {
    // A fork runs one preset: the one it names, else the one its parent ran with. Either needs the front's decision on it.
    const found = await planStudioFork(state, runId, request, undefined, studioThreadScope(context), graphChangeActor(req), studioPresetDecisions(context), true);
    const isBridge = state.entries.get(found.entryId)?.kind === BRIDGE_ENTRY_KIND;
    const { caller, request: input } = await requestForCaller(context, found.threadId, found.core.input, { isStored: true, isBridge });
    const planned = { ...found, core: { ...found.core, input } };
    // A fork or replay does not start ahead of a run that waits to start on its thread: it is refused, as a state-edit
    // fork on that thread is (fork/thread-state.ts), and its dry run (the preview) says so first.
    if (planned.threadId !== null) {
      const waiting = await waitingRunsOf(state, planned.threadId);
      if (waiting.length > 0) throw await threadBusyRefusal(state, planned.threadId, waiting);
    }
    if (dryRun) { reply.json(200, { plan: planned.plan }); return; }
    if (planned.threadId !== null) {
      // As for ordinary starts, protect the pre-event dispatch gap from DELETE and other starts.
      release = await admitOnThread(state.devStore, planned.threadId);
      // The thread may have been deleted while admission waited.
      if (external) await threadFromRecords(state, planned.threadId); else threadFromState(state, planned.threadId);
      // Only native bridge replay needs an idle thread (the child holds one native session per thread);
      // an Omega workflow fork has independent checkpoint state and may start beside an executing run (not ahead of a waiting one, above).
      const nativeReplay = state.entries.get(planned.entryId)?.kind === BRIDGE_ENTRY_KIND;
      const busy = nativeReplay ? await busyRunsOf(state, planned.threadId) : [];
      if (busy.length > 0) throw await threadBusyRefusal(state, planned.threadId, busy);
    }
    const lineage = studioLineage(state.devStore);
    // With a run store URL the chain's root is read from the run store, before the run starts (the parent's lineage never changes).
    const parentRoot = external ? await state.devStore.lineageRecords.rootOf(runId) : undefined;
    const runtime = external && Object.hasOwn(planned.execution, "runtime") ? planned.execution.runtime : undefined;
    const bound = withStudioAskHandleBinding(context, planned.execution, planned.threadId);
    const execution = keepReplicaIncarnation({ ...bound, ...signedInBy(caller) }, bound);
    const askPrincipal = execution.askHandles?.userId;
    const started = startStudioExecution(withStudioServerAuthUser(execution, studioServerAuthUser(context)), {
      kind: "fork", input: planned.core.input,
      from: { ...planned.core, ...(planned.allowUnfingerprintedCheckpoint === true ? { allowUnfingerprintedCheckpoint: true } : {}) },
      ...(planned.breakpoints === undefined ? {} : { breakpoints: planned.breakpoints })
    }, {
      threadId: planned.threadId, startedAs: { repeats: runId },
      onRunId: (id) => {
        newRunId = id;
        const createdAt = new Date().toISOString();
        const policy = askPrincipal === undefined ? undefined : { runId: id, askPrincipal, createdAt };
        if (external) {
          // The run's link and lineage commit in one Postgres transaction (a managed revision's: its revision gate); the request's key names the run in the same transaction.
          return state.devStore.forkRecords!.recordFork({
            ...(policy === undefined ? {} : { policy }),
            link: { runId: id, threadId: planned.threadId, entryId: planned.entryId, createdAt },
            lineage: {
              relation: planned.plan.kind, parentRunId: runId, parentCheckpointId: planned.plan.checkpointId, parentStep: planned.plan.step, rootRunId: parentRoot!,
              editedNodeIds: planned.plan.editedNodeIds, inheritedNodeIds: planned.plan.inheritedNodeIds, reason: request.reason ?? null, createdAt
            },
            ...(key === undefined ? {} : { idempotencyKey: key }), ...(runtime === undefined ? {} : { runtime })
          }).then(() => { release?.(); });
        }
        state.devStore.threads.link({ runId: id, threadId: planned.threadId, entryId: planned.entryId, createdAt });
        if (policy !== undefined) state.devStore.policies.set(policy);
        lineage.record(id, {
          relation: planned.plan.kind, parentRunId: runId, parentCheckpointId: planned.plan.checkpointId, parentStep: planned.plan.step,
          rootRunId: lineage.rootOf(runId),
          editedNodeIds: planned.plan.editedNodeIds, inheritedNodeIds: planned.plan.inheritedNodeIds, reason: request.reason ?? null,
          createdAt: new Date().toISOString()
        });
        if (key !== undefined) state.devStore.idempotency.attach(key, "run", id);
        release?.();
      }
    });
    // Pre-event SDK refusal must release admission too, without creating a run or a link.
    void started.started.then(() => release?.(), () => release?.());
    if (background) await started.started; else await started.completed;
    const run = await readRunView(state, newRunId!);
    const receipt = await state.controls.receipts.append({
      action: planned.plan.kind === "fork" ? "run.fork" : "run.replay", operationId: "forkRun", runId: run.id, threadId: planned.threadId,
      summary: summaryOf(planned.plan), actor: studioReceiptActor(context),
      detail: { parentRunId: runId, checkpointId: planned.plan.checkpointId, step: planned.plan.step, editedNodeIds: [...planned.plan.editedNodeIds],
        ...(request.preset === undefined ? {} : { preset: request.preset === null ? null : { id: request.preset.id, ...(request.preset.version === undefined ? {} : { version: request.preset.version }) } }),
        reason: request.reason ?? null, status: run.status, plan: planned.plan as unknown as JsonValue, planHash: hashOf(planned.plan) }
    });
    await state.controls.interrupts.syncRun(run.id).catch(() => undefined);
    if (key !== undefined) await keys.complete(key, background ? 202 : 201);
    const result: StudioForkResult = { run, plan: planned.plan };
    reply.json(background ? 202 : 201, result, { location: `/studio/v1/runs/${encodeURIComponent(run.id)}`, [STUDIO_RECEIPT_HEADER]: receipt.id });
  } catch (error) {
    // The run's own error is the answer: with a run store URL a key store that fails here must not replace it (the key expires on its own).
    const settled = key === undefined ? undefined : newRunId === undefined ? () => keys.abandon(key) : () => keys.complete(key, background ? 202 : 201);
    if (settled !== undefined) { if (external) await Promise.resolve().then(settled).catch(() => undefined); else await settled(); }
    throw error;
  } finally { release?.(); }
}

/**
 * "Forked at step 2: edited route" / "Replayed from step 3", and ", with setting Draft v2" (or ", with the settings as
 * written") when the fork named a setting (the plan's `settings`). The run it came from is the receipt's `detail.parentRunId`, never its words: the run record shows
 * them in a default view, where no id is said (STUDIO-10X calm rule 9).
 */
function summaryOf(plan: StudioForkPlan): string {
  const settings = plan.settings === undefined ? "" : plan.settings.preset === null ? ", with the settings as written"
    : `, with setting ${plan.settings.preset.name} v${plan.settings.preset.version}`;
  return (plan.kind === "fork"
    ? `Forked at step ${plan.step}: edited ${plan.editedNodeIds.join(", ")}`
    : `Replayed from step ${plan.step}`) + settings;
}

function hashOf(plan: StudioForkPlan): string {
  return `sha256:${createHash("sha256").update(canonicalJson(plan)).digest("hex")}`;
}

function planOfReceipt(value: unknown): StudioForkPlan | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as StudioForkPlan : undefined;
}

/**
 * A fork or replay copies the checkpoint's state, so under serve any checkpoint but its thread's head needs the thread-read
 * decision first, even for a dry run (the plan names the checkpoint's nodes). The body is read once here and handed to the
 * fork unchanged; a body the fork would refuse names no checkpoint here and is refused there, as before.
 */
async function forkRunDecided(context: StudioRouteContext): Promise<void> {
  const { req, state } = context;
  const raw = await readBody(req, state.maxBodyBytes);
  let checkpointId: string | undefined;
  try { checkpointId = parseStudioForkRequest(parseJsonBody(raw) as JsonValue).checkpointId; } catch { checkpointId = undefined; }
  if (checkpointId !== undefined) {
    state.controls.deploymentStop.assertRunning();
    const runId = decodePathSegment(context.params.runId ?? "", "run id");
    const parentThread = state.devStore.threads.linkOf(runId)?.threadId;
    if (parentThread !== undefined && parentThread !== null) await withoutReadDecision(context, parentThread, checkpointId, "Forking from this checkpoint");
  }
  await forkRun({ ...context, req: replayRequest(req, raw) });
}

export const forkRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/fork", group: "api", operationId: "forkRun", handle: forkRunDecided },
  { method: "POST", path: "/studio/v1/threads/{threadId}/copy", group: "api", operationId: "copyThread", handle: copyStudioThread },
  { method: "POST", path: "/studio/v1/threads/import", group: "api", operationId: "importThread", handle: importStudioThread },
  { method: "POST", path: "/studio/v1/threads/{threadId}/state", group: "api", operationId: "updateThreadState", handle: updateThreadStateDecided },
  { method: "POST", path: "/studio/v1/threads/{threadId}/seed", group: "api", operationId: "seedThread", handle: seedStudioThread }
];
