// Native bridge update_state, not an Omega fork. Reuse the existing run recorder and resume transport (including
// worker IPC), but send only the adapter's update-only envelope. The native SDK owns reducers and node validation.
import { createHash } from "node:crypto";
import { canonicalJson, type AgentWorkflowCheckpoint, type JsonObject } from "@omega/core";
import {
  STUDIO_NOT_REWOUND, STUDIO_RECEIPT_HEADER, StudioProtocolError, type StudioForkPlan, type StudioRunView,
  type StudioThreadStateUpdate, type StudioThreadStateUpdateResult
} from "@omega/studio-protocol";
import {
  BRIDGE_ENTRY_KIND, BRIDGE_SEED_SUPERSTEPS_MAX, BRIDGE_SEED_UPDATES_MAX, BridgeThreadConflict, BridgeThreadStore, bridgeDataRoot, bridgeReplayCheckpointId,
  type BridgeSeedSuperstep, type BridgeThreadCopyApp, type BridgeThreadHistoryApp, type BridgeThreadSeedApp
} from "@omega/studio-adapter-bridge";
import { runRow } from "../runs/run-row.js";
import { takesBridgeStateEdit } from "./bridge-state-edit.js";
import { holdsHidden } from "./hidden-parts.js";
import { hidesAny, valuesWithKeptHidden } from "./kept-hidden.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { startStudioExecution } from "../run-execution.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { busyRunsOf, threadBusyRefusal } from "../runs/multitask.js";
import { runState } from "../threads/history-view.js";
import { threadFromState } from "../threads/run-start.js";
import { readRunView } from "../threads/run-views.js";
import { threadHistoryPlace } from "../threads/thread-head.js"; import { BRIDGE_NAMESPACE_READ_LIMIT } from "../threads/bridge-subgraph-read.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { studioServerAuthUser, withStudioServerAuthUser } from "../receipts/auth-user.js";

/** One update of a seed superstep (LangGraph Platform threads.create): values, or a Command's update/goto, as asNode. */
export interface StudioBridgeSeedUpdate {
  readonly values?: JsonObject;
  readonly asNode: string;
  readonly command?: JsonObject;
}
export interface StudioBridgeSeedSuperstep { readonly updates: readonly StudioBridgeSeedUpdate[] }

/** Runs that hold thread state: a confirmed refused native edit (no native write) is an audit attempt, not state. */
function stateRuns(state: StudioServerState, threadId: string): string[] {
  return state.devStore.threads.runsOf(threadId).filter((runId) => {
    const bridge = state.devStore.index.get(runId)?.checkpoints.at(-1)?.state.bridge;
    return !(isObject(bridge) && bridge.stateEdit === "native-update-only-v1" && bridge.stateEditOutcome === "refused");
  });
}

/**
 * The answer to an as_node the native graph does not declare (the bridge's `unknown_state_node`). The native SDK decides it, after
 * the attempt's run is recorded: that run's input, its thread link and its lineage name the caller's raw node, so they are deleted
 * whole (`forgetUnknownNodeAttempt`) under the thread's admission before this answers, where Studio holds the run's records. The
 * answer does not name the node.
 */
async function refuseUnknownNode(state: StudioServerState, threadId: string, runId: string | undefined): Promise<never> {
  // A delete that fails keeps the refusal: the caller still gets the one answer, and the log names no node.
  if (runId !== undefined) await forgetUnknownNodeAttempt(state, runId).catch(() => console.warn("studio_unknown_node_attempt_delete_failed", { threadId, runId }));
  throw new StudioProtocolError("invalid_request", "Invalid LangGraph state update, node or checkpoint", 422, { threadId, refusal: "unknown_state_node" });
}

/** Why the graph's own process took no update: its fields where the update named another one (it names nothing of the request). */
function refusedUpdateWords(output: unknown): string {
  const said = isObject(output) ? output.error : undefined;
  return typeof said === "string" && said.startsWith(UNKNOWN_FIELD) ? said.slice(0, 1_000) : "Invalid LangGraph state update, node or checkpoint";
}
const UNKNOWN_FIELD = "This nested graph has no such field.";

/**
 * Deletes a refused attempt's run with its events, link, lineage, notices and core record (on a run store URL: there, then its local rows).
 * A store whose core records Studio does not hold (a project module's run store) keeps the attempt whole, as it keeps every run: Studio
 * deletes no records there (`deleteRuns` answers it as kept), so the attempt stays listed as the failed run it is.
 */
async function forgetUnknownNodeAttempt(state: StudioServerState, runId: string): Promise<void> {
  const { devStore } = state;
  if (devStore.runStoreExternal) {
    const deletion = devStore.records.deletion;
    if (deletion === undefined) return;
    await deletion.deleteRun({ runId, at: new Date().toISOString(), check: () => undefined });
    devStore.deleteLocalRunRows([runId]);
  } else if (devStore.deleteRuns([runId]).deleted.length === 0) return;
  devStore.notices.deleteForRun(runId);
  state.reads.registry.failures.delete(runId);
  state.reads.registry.touch(runId);
}

/**
 * The native LangGraph bridge execution of a thread's entry, when it proves update_state (else undefined). Seeding
 * also requires checkpoint replay (`requireReplay`); an update_state edit does not, so a compile-time-interrupt graph
 * (no idle replay) still takes its state edits.
 */
function nativeStateEditExecution(state: StudioServerState, entryId: string | null, requireReplay = true) {
  const execution = entryId === null ? undefined : state.executions.get(entryId);
  if (entryId === null || state.entries.get(entryId)?.kind !== BRIDGE_ENTRY_KIND || execution === undefined
      || !(requireReplay ? takesBridgeStateEdit(execution.fixture.workflow.metadata)
        : execution.fixture.workflow.metadata?.bridgeFramework === "langgraph"
          && execution.fixture.workflow.metadata.bridgeState === "native"
          && execution.fixture.workflow.metadata.bridgeStateEdit === "native-update-only-v1")
      || execution.fixture.app === undefined) return undefined;
  return execution;
}

/**
 * Seed an EMPTY Python LangGraph bridge thread before its first run, as LangGraph does (threads.create supersteps):
 * the bridge applies each superstep's updates with update_state in its own checkpointer, the first on the empty
 * config, each later one on the newest checkpoint. No node executes and no Omega run is created. The caller holds
 * the thread's admission (none is taken here). Atomic: on a failure whose rollback is not confirmed by the bridge,
 * the bridge thread's checkpoints are deleted before this throws.
 */
export async function seedBridgeThread(state: StudioServerState, threadId: string, supersteps: readonly StudioBridgeSeedSuperstep[]): Promise<void> {
  const thread = threadFromState(state, threadId);
  // Bounds arrive validated; re-check them (and each update's shape) before any request.
  const invalid = (message: string): never => { throw new StudioProtocolError("invalid_request", message, 422, { threadId }); };
  if (!Array.isArray(supersteps) || supersteps.length < 1 || supersteps.length > BRIDGE_SEED_SUPERSTEPS_MAX) {
    invalid(`A seed has 1-${String(BRIDGE_SEED_SUPERSTEPS_MAX)} supersteps`);
  }
  const wire: BridgeSeedSuperstep[] = supersteps.map((step) => {
    if (!isObject(step) || !Array.isArray(step.updates) || step.updates.length < 1 || step.updates.length > BRIDGE_SEED_UPDATES_MAX) {
      invalid(`Each seed superstep has 1-${String(BRIDGE_SEED_UPDATES_MAX)} updates`);
    }
    return { updates: step.updates.map((update) => {
      const values = isObject(update) && Object.hasOwn(update, "values") ? update.values : undefined;
      const command = isObject(update) && Object.hasOwn(update, "command") ? update.command : undefined;
      if (!isObject(update) || typeof update.asNode !== "string" || update.asNode === ""
          || (values === undefined) === (command === undefined) || (values !== undefined && !isObject(values))
          || (command !== undefined && !isObject(command))) {
        invalid("Each seed update names asNode and has either values or a command");
      }
      return { ...(values === undefined ? {} : { values: values as JsonObject }), ...(command === undefined ? {} : { command: command as JsonObject }),
        as_node: update.asNode };
    }) };
  });
  const execution = nativeStateEditExecution(state, thread.entryId);
  const app = execution?.fixture.app as (BridgeThreadSeedApp & BridgeThreadCopyApp & BridgeThreadHistoryApp) | undefined;
  if (app?.seedBridgeThread === undefined) throw new StudioProtocolError("checkpoint_not_forkable",
    "This agent's threads cannot be seeded: its process does not prove native LangGraph update_state", 409, { threadId });
  state.controls.deploymentStop.assertRunning();
  if (stateRuns(state, threadId).length > 0) throw new StudioProtocolError("invalid_run",
    "Only a thread with no run yet can be seeded", 409, { threadId });
  // Never let an uncertain outcome's cleanup reach native state this seed did not write (e.g. an earlier seed).
  const head = await app.readBridgeHistory?.(threadId, 1);
  if (head?.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy; nothing was seeded", 409, { threadId });
  if (head?.status !== "ok" || head.checkpoints.length > 0) throw new StudioProtocolError("invalid_run",
    "The bridge thread already has native state, or it could not be read; nothing was seeded", 409, { threadId });
  const result = await app.seedBridgeThread(threadId, wire);
  if (result.status === "seeded") return;
  if (result.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy; nothing was seeded", 409, { threadId });
  if (result.status === "not_empty") throw new StudioProtocolError("invalid_run",
    "The bridge thread already has native state; nothing was seeded", 409, { threadId });
  // The bridge refused before writing, or rolled its own writes back before answering.
  if (result.status === "invalid") throw new StudioProtocolError("invalid_request",
    "Invalid LangGraph seed: undeclared state keys, node or command; nothing was seeded", 422, { threadId });
  if (result.status === "too_large") throw new StudioProtocolError("invalid_request",
    "The LangGraph seed is larger than the 64 MiB seed body cap; nothing was seeded", 413, { threadId });
  if (result.status === "unsupported") throw new StudioProtocolError("checkpoint_not_forkable",
    "This agent's process does not support native thread seeding", 409, { threadId });
  // Unknown settlement: the bridge may have committed some supersteps. Delete them (best effort) before throwing.
  // A seed that outlives the client's timeout can still commit after this answers, so an unconfirmed forget (busy or
  // ambiguous) must leave the thread fenced: no run, update or copy may continue from a seed reported as failed, and
  // deleting the thread (which meets the same busy bridge) keeps the fence until a forget is confirmed.
  const fence = new BridgeThreadStore(bridgeDataRoot(state.project.root, process.env), thread.entryId!);
  const clearFence = fence.beginDeletion(threadId);
  const cleanup = await app.forgetBridgeThread?.(threadId).catch(() => "ambiguous" as const);
  if (cleanup === true) clearFence();
  throw new StudioProtocolError("run_failed", cleanup === true
    ? "The native bridge seed did not complete; the bridge thread's checkpoints were deleted"
    : "The native bridge seed did not complete and deleting its checkpoints was not confirmed; delete the thread", 502,
    { threadId, cleanup: cleanup === true ? "deleted" : "uncertain" });
}

/** A state write that carries values: the bridge takes no write without them (thread-state.ts refuses it before this runs). */
export type BridgeStateWrite = StudioThreadStateUpdate & { readonly values: NonNullable<StudioThreadStateUpdate["values"]> };

/** False leaves the existing Omega workflow / non-capable bridge / Omega Agents path entirely alone. */
export async function updateBridgeThreadState(context: StudioRouteContext, threadId: string, request: BridgeStateWrite): Promise<boolean> {
  const { state, reply } = context;
  const initial = threadFromState(state, threadId);
  const execution = nativeStateEditExecution(state, initial.entryId, false);
  if (execution === undefined) return false;
  const app = execution.fixture.app as (NonNullable<typeof execution.fixture.app> & BridgeThreadHistoryApp);
  const release = await admitOnThread(state.devStore, threadId);
  try {
    threadFromState(state, threadId); // A deletion can have held admission while this request waited.
    state.controls.deploymentStop.assertRunning();
    const busy = await busyRunsOf(state, threadId);
    if (busy.length > 0) throw await threadBusyRefusal(state, threadId, busy);
    if (stateRuns(state, threadId).length === 0) {
      await updateEmptyBridgeThread(context, threadId, request, execution, app);
      return true;
    }
    // A checkpoint id that names the thread's current head while that head has no native mapping (a run that waits at an interrupt records a head that is no native
    // checkpoint of its own) is an update at the head: LangGraph's get_state then update_state({ checkpoint }) at a waiting thread. It is decided here, under the thread's
    // admission, so a head that moved is not mistaken: any other unmapped checkpoint keeps its refusal.
    let pinned = request.checkpointId;
    if (pinned !== undefined) {
      const head = await currentHeadCheckpoint(state, threadId);
      if (head !== undefined && head.id === pinned && bridgeReplayCheckpointId(head as AgentWorkflowCheckpoint, execution.fixture.workflow.id, threadId) === undefined) pinned = undefined;
    }
    // A child may commit an edit and die before its identity frame reaches Studio. Under the same thread
    // admission as execution, read the native root head before selecting an implicit checkpoint. An unmapped
    // head is an uncertain outcome, not permission to silently branch from Studio's stale tail.
    let nativeHead: string | undefined;
    if (pinned === undefined) {
      const history = await app.readBridgeHistory?.(threadId, 1);
      if (history?.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy", 409, { threadId });
      nativeHead = history?.status === "ok" ? history.checkpoints[0]?.checkpoint_id : undefined;
      if (nativeHead === undefined) throw new StudioProtocolError("invalid_run",
        "The current native root head could not be reconciled; no state edit was dispatched", 409, { threadId });
    }
    // The optional public id is never used as a native id. Only a root mapping from THIS entry/thread is accepted.
    let selected: { parent: StudioRunView; checkpoint: AgentWorkflowCheckpoint; sdk: string } | undefined;
    // Whether a run of this thread has the named checkpoint at all, mapped or not.
    let named = false;
    for (const runId of [...state.devStore.threads.runsOf(threadId)].reverse()) {
      const parent = await readRunView(state, runId);
      for (const checkpoint of [...parent.checkpoints].reverse()) {
        if (pinned !== undefined && checkpoint.id !== pinned) continue;
        named = true;
        const sdk = bridgeReplayCheckpointId(checkpoint as AgentWorkflowCheckpoint, execution.fixture.workflow.id, threadId);
        if (sdk !== undefined && (nativeHead === undefined || sdk === nativeHead)) {
          selected = { parent, checkpoint: checkpoint as AgentWorkflowCheckpoint, sdk };
          break;
        }
      }
      if (selected !== undefined) break;
    }
    if (selected === undefined) {
      if (pinned === undefined && request.checkpointId === undefined) throw new StudioProtocolError("invalid_run",
        "The native root head has no Studio mapping; an earlier state edit may have committed. Reconcile native history before editing again.", 409, { threadId });
      // A checkpoint no run of the thread has is not found, as the read answers; one it has without a mapping is 422.
      if (!named) throw new StudioProtocolError("checkpoint_not_found", `No run of thread ${threadId} has checkpoint ${request.checkpointId}`, 404,
        { threadId, checkpointId: request.checkpointId });
      throw new StudioProtocolError("checkpoint_not_found", "No mapped native root checkpoint exists on this thread", 422,
        { threadId, checkpointId: request.checkpointId });
    }
    const { parent, checkpoint, sdk } = selected;
    const update = await keptNativeValues(state, app, threadId, request, sdk);
    const stored = await state.devStore.runs.get(parent.id);
    const settings = (stored?.input ?? (await runRow(state.devStore.runStore.index, parent.id))?.input)?.metadata;
    // Preserve native config/context, not experiment approval or Omega-specific continuation metadata.
    const metadata: JsonObject = {
      studioBridgeStateEdit: { checkpointId: checkpoint.id },
      ...(isObject(settings?.configurable) ? { configurable: settings.configurable } : {}),
      ...(isObject(settings?.context) ? { context: settings.context } : {})
    };
    // checkpoint_ns edits one subgraph namespace; checkpoint_id then only pins the unchanged root head it applies under.
    const envelope = { __omega_command__: {
      update, checkpoint_id: sdk, ...(request.asNode === undefined ? {} : { as_node: request.asNode }),
      ...(request.checkpointNs === undefined ? {} : { checkpoint_ns: request.checkpointNs })
    } };
    // A normal recorded run whose app call is a native resume transport. This works for in-process and remote apps
    // without weakening the global bridge-fork refusal or adding a client-controlled execution mode/metadata key.
    const fixture = { ...execution.fixture, app: { ...app,
      runWorkflow: (workflow: Parameters<typeof app.runWorkflow>[0], input: Parameters<typeof app.runWorkflow>[1], options: Parameters<typeof app.runWorkflow>[2]) =>
        app.resumeWorkflow(workflow, input, { ...options, checkpoint, previousSteps: [], previousCheckpoints: [] })
    } };
    let newRunId: string | undefined;
    const lineage = studioLineage(state.devStore);
    const started = startStudioExecution(withStudioServerAuthUser({ ...execution, fixture }, studioServerAuthUser(context)), { kind: "run", request: {
      input: envelope, sessionId: threadId, ...(Object.keys(metadata).length === 0 ? {} : { metadata })
    } }, {
      threadId,
      onRunId: id => {
        newRunId = id;
        state.devStore.threads.link({ runId: id, threadId, entryId: initial.entryId, createdAt: new Date().toISOString() });
        lineage.record(id, { relation: "fork", parentRunId: parent.id, parentCheckpointId: checkpoint.id, parentStep: checkpoint.superstep + 1,
          rootRunId: lineage.rootOf(parent.id), editedNodeIds: request.asNode === undefined ? [] : [request.asNode], inheritedNodeIds: [],
          reason: request.reason ?? null, createdAt: new Date().toISOString() });
      }
    });
    const record = await started.completed;
    if (record.run.status !== "succeeded") {
      const output = record.run.output;
      const code = isObject(output) ? output.code : undefined;
      if (code === "thread_busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy", 409, { threadId });
      if (code === "invalid_state_update") throw new StudioProtocolError("invalid_request", refusedUpdateWords(output), 422, { threadId });
      if (code === "unknown_state_node") await refuseUnknownNode(state, threadId, newRunId);
      throw new StudioProtocolError("run_failed", "The native bridge state update did not complete; inspect the run before retrying", 502, { runId: newRunId! });
    }
    const run = await readRunView(state, newRunId!);
    const writtenState = runState(run);
    const plan: StudioForkPlan = {
      kind: "fork", runId: parent.id, checkpointId: checkpoint.id, step: checkpoint.superstep + 1,
      editedNodeIds: request.asNode === undefined ? [] : [request.asNode], inheritedNodeIds: [],
      reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: writtenState.next, wasFrontier: checkpoint.nextNodeIds,
      willRun: [], nowUnreachable: [], inheritedDecisions: [], droppedDecisions: [],
      drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [...STUDIO_NOT_REWOUND]
    };
    const receipt = await state.controls.receipts.append({
      action: "run.fork", operationId: "updateThreadState", runId: run.id, threadId, actor: studioReceiptActor(context),
      summary: `Updated native thread state${request.asNode === undefined ? "" : `: ${request.asNode}`}`,
      detail: { kind: "update_state", parentRunId: parent.id, checkpointId: checkpoint.id, nativeCheckpointId: sdk,
        asNode: request.asNode ?? null, checkpointNs: request.checkpointNs ?? null, keys: Object.keys(request.values), reason: request.reason ?? null, status: run.status,
        planHash: `sha256:${createHash("sha256").update(canonicalJson(plan)).digest("hex")}` }
    });
    const result: StudioThreadStateUpdateResult = { run, plan, state: writtenState };
    reply.json(201, result, { location: `/studio/v1/runs/${encodeURIComponent(run.id)}`, [STUDIO_RECEIPT_HEADER]: receipt.id });
    return true;
  } finally { release(); }
}

/**
 * The values to write, with each part that came back as Studio showed it, hidden, put back from what the graph holds at the checkpoint
 * (the namespace's newest for a subgraph); refused where it is not clear which one it is, or where the graph cannot be read.
 */
async function keptNativeValues(state: StudioServerState, app: BridgeThreadHistoryApp, threadId: string, { values, checkpointNs }: BridgeStateWrite, sdk: string): Promise<JsonObject> {
  const { secrets } = state;
  if (secrets === undefined || secrets.forms().length === 0 || !holdsHidden(values)) return values;
  const history = await app.readBridgeHistory?.(threadId, BRIDGE_NAMESPACE_READ_LIMIT, checkpointNs);
  if (history?.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy", 409, { threadId });
  const rows = history?.status === "ok" ? history.checkpoints : [];
  const held = (checkpointNs === undefined ? rows.find((row) => row.checkpoint_id === sdk) : rows[0])?.values;
  return isObject(held) && !hidesAny(held, secrets) ? values : valuesWithKeptHidden(values, isObject(held) ? held : undefined, secrets);
}

/**
 * The newest checkpoint of the thread's newest run that has one, or undefined. A recorded edit that left the root as it was is passed
 * over: a refused one wrote nothing, and one inside a nested graph wrote there only, so the run that waits is still where it was.
 */
async function currentHeadCheckpoint(state: StudioServerState, threadId: string): Promise<StudioRunView["checkpoints"][number] | undefined> {
  for (const runId of [...state.devStore.threads.runsOf(threadId)].reverse()) {
    const view = await readRunView(state, runId);
    const last = view.checkpoints.at(-1);
    if (last !== undefined && threadHistoryPlace(view) !== "beside") return last;
  }
  return undefined;
}

/**
 * An EMPTY thread's first update_state (LangGraph: update_state on a fresh thread with an explicit as_node). It is a
 * recorded run whose native update writes the thread's first checkpoint; no node executes. Caller holds admission.
 */
async function updateEmptyBridgeThread(context: StudioRouteContext, threadId: string, request: BridgeStateWrite,
  execution: NonNullable<ReturnType<typeof nativeStateEditExecution>>, app: BridgeThreadHistoryApp): Promise<void> {
  const { state, reply } = context;
  if (request.checkpointId !== undefined) throw new StudioProtocolError("checkpoint_not_found", "This thread has no checkpoint yet", 422,
    { threadId, checkpointId: request.checkpointId });
  if (request.asNode === undefined) throw new StudioProtocolError("as_node_required",
    "Name the node the values are written as (asNode): a thread with no run has no node to infer it from", 422, { threadId, nodeIds: [] });
  // A fenced thread (a seed or deletion whose bridge cleanup is unconfirmed) may still be changing natively: never write.
  const threadEntry = threadFromState(state, threadId).entryId;
  try { new BridgeThreadStore(bridgeDataRoot(state.project.root, process.env), threadEntry!).assertActive(threadId); }
  catch (error) { if (error instanceof BridgeThreadConflict) throw new StudioProtocolError("thread_busy", error.message, 409, { threadId }); throw error; }
  // Native state that Studio never recorded is not an empty thread: never write over it.
  const history = await app.readBridgeHistory?.(threadId, 1);
  if (history?.status === "busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy", 409, { threadId });
  if (history?.status !== "ok" || history.checkpoints.length > 0) throw new StudioProtocolError("invalid_run",
    "The bridge thread has native state without a Studio run; no state edit was dispatched", 409, { threadId });
  const envelope = { __omega_command__: { update: request.values, as_node: request.asNode } };
  let newRunId: string | undefined;
  const started = startStudioExecution(execution, { kind: "run", request: {
    input: envelope, sessionId: threadId, metadata: { studioBridgeStateEdit: { checkpointId: null } }
  } }, {
    threadId,
    onRunId: id => {
      newRunId = id;
      state.devStore.threads.link({ runId: id, threadId, entryId: threadFromState(state, threadId).entryId, createdAt: new Date().toISOString() });
    }
  });
  const record = await started.completed;
  if (record.run.status !== "succeeded") {
    const output = record.run.output;
    const code = isObject(output) ? output.code : undefined;
    if (code === "thread_busy") throw new StudioProtocolError("thread_busy", "The bridge thread is busy", 409, { threadId });
    if (code === "invalid_state_update") throw new StudioProtocolError("invalid_request", "Invalid LangGraph state update, node or checkpoint", 422, { threadId });
    if (code === "unknown_state_node") await refuseUnknownNode(state, threadId, newRunId);
    throw new StudioProtocolError("run_failed", "The native bridge state update did not complete; inspect the run before retrying", 502, { runId: newRunId! });
  }
  const run = await readRunView(state, newRunId!);
  const writtenState = runState(run);
  const written = run.checkpoints.at(-1);
  const plan: StudioForkPlan = {
    kind: "fork", runId: run.id, checkpointId: written?.id ?? "", step: 0, editedNodeIds: [request.asNode], inheritedNodeIds: [],
    reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: writtenState.next, wasFrontier: [],
    willRun: [], nowUnreachable: [], inheritedDecisions: [], droppedDecisions: [],
    drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [...STUDIO_NOT_REWOUND]
  };
  const receipt = await state.controls.receipts.append({
    action: "run.fork", operationId: "updateThreadState", runId: run.id, threadId, actor: studioReceiptActor(context),
    summary: `Updated native thread state: ${request.asNode}`,
    detail: { kind: "update_state", parentRunId: null, checkpointId: null, nativeCheckpointId: null,
      asNode: request.asNode, keys: Object.keys(request.values), reason: request.reason ?? null, status: run.status,
      planHash: `sha256:${createHash("sha256").update(canonicalJson(plan)).digest("hex")}` }
  });
  const result: StudioThreadStateUpdateResult = { run, plan, state: writtenState };
  reply.json(201, result, { location: `/studio/v1/runs/${encodeURIComponent(run.id)}`, [STUDIO_RECEIPT_HEADER]: receipt.id });
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
