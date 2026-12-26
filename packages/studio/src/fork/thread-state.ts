// `POST /studio/v1/threads/{threadId}/state` (LangGraph's update_state): one concern. It writes values as a node's
// output at a checkpoint of one of the thread's runs (the newest run's newest writable one by default; a named
// `checkpointId` of ANY run in the thread, as LangGraph's time travel edits an earlier checkpoint), through the fork planner (the same checks as a fork's edit), as a
// NEW run on the thread that executes nothing: core's resume stops it at the edited checkpoint (`pauseAtStart`), so it
// is `paused` there and Continue runs on. It writes its own receipt (receipts/write-receipts.ts leaves it alone).

import { createHash } from "node:crypto";
import { canonicalJson, type JsonObject, type JsonValue } from "@omega/core";
import {
  isJsonObject, parseStudioThreadStateUpdate, STUDIO_RECEIPT_HEADER, StudioProtocolError, type StudioRunView, type StudioThreadStateUpdate, type StudioThreadStateUpdateResult,
  type StudioCheckpoint, type StudioForkPatchOperation, type StudioForkStatePatchOperation
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { addRunTurns, CHAT_EDITS, CHAT_SCOPE, chatEditKey, chatInputScope, hasChatTurns, hasExplicitChatEdit, matchingChatEdits } from "../chat-messages-state.js";
import { priorChat, type ChatPrior } from "../threads/thread-messages.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { startStudioExecution, type StudioExecution } from "../run-execution.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { threadIdOf } from "../routes/threads.js";
import { restoreStudioAskHandleBinding, withStudioAskHandleBinding } from "../runs/ask-handle-scope.js";
import { inheritedStudioRunOptions } from "../runs/durability.js";
import { busyRunsOf, threadBusyRefusal } from "../runs/multitask.js";
import { repeatedWithoutReducer, repeatedWithoutReducerRefusal } from "../runs/update-pairs.js";
import { runState } from "../threads/history-view.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { threadFromState, withoutReadDecision } from "../threads/run-start.js";
import { assertThreadWriteInScope } from "../threads/thread-stamp.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { readPlanningRunView, readRunView } from "../threads/run-views.js";
import { graphChangeActor, planStudioFork, type StudioChildForkTarget, type StudioPlannedFork } from "./fork-plan.js";
import { childCheckpoints, childrenIn, finishedChildrenIn } from "../threads/subgraph-state.js";
import { storedChildrenIn, type StoredLevel } from "../threads/stored-subgraphs.js";
import { updateBridgeThreadState } from "./bridge-thread-state.js";
import { HIDDEN, holdsHidden } from "./hidden-parts.js";
import { hidesAny, isKeptName, withKeptHidden } from "./kept-hidden.js";

export async function updateThreadState(context: StudioRouteContext): Promise<void> {
  const { req, state } = context;
  const external = state.devStore.runStoreExternal;
  const threadOf = external ? threadFromRecords : threadFromState;
  const thread = await threadOf(state, threadIdOf(context));
  const request = parseStudioThreadStateUpdate(parseJsonBody(await readBody(req, state.maxBodyBytes)) as JsonValue);
  // Under omega serve, the thread is checked against the front's owner filter once the body is in (SEED-1), and again under admission below.
  const scoped = external ? await state.devStore.records.threads.get(thread.id) : undefined;
  assertThreadWriteInScope(context, thread.id, scoped?.metadata);
  // A native LangGraph bridge entry writes an empty thread's first state itself (update_state with asNode).
  if (thread.entryId !== null && state.entries.get(thread.entryId)?.kind === "bridge") {
    // The bridge takes a values object only: a write that names the node and no values is refused before anything is read or sent.
    const values = ownField(request, "values");
    if (values === undefined) {
      throw new StudioProtocolError("invalid_request", "A LangGraph bridge agent's state write takes a values object: values is required for this agent", 422, { field: "values" });
    }
    const newest = (await idleThreadRuns(state, thread.id, true)).at(-1);
    if (await updateBridgeThreadState(context, thread.id, { ...request, values })) return;
    if (newest === undefined) throw noState(thread.id);
    throw new StudioProtocolError("checkpoint_not_forkable",
      "This agent's threads are append-only: its thread state lives with its own process. Start a new thread instead", 409, { runId: newest });
  }
  // As a fork does (fork/routes.ts): hold the thread's start admission from the busy check through planning and the
  // start until the new run links (or the start fails), so a start in its pre-event window is never forked beside.
  // startStateWrite takes no admission itself (a decision's update takes its own in decision-update.ts), so this is the only hold.
  const release = await admitOnThread(state.devStore, thread.id);
  try {
    const current = await threadOf(state, thread.id); // The thread may have been deleted while admission waited.
    assertThreadWriteInScope(context, thread.id, current.metadata);
    const runIds = await idleThreadRuns(state, thread.id);
    if (external && request.checkpointId !== undefined) {
      await withoutReadDecision(context, thread.id, request.checkpointId, "Updating the state from this checkpoint");
    }
    const write = await planStateWrite(state, runIds.at(-1)!, request, runIds, undefined, graphChangeActor(req));
    const prior = write.prior ?? (hasChatTurns(write.planned.core.checkpoint.state)
      ? await priorChat(state, write.planned.threadId, write.runId) : undefined);
    const started = await startStateWrite(state, write, context, { pauseAtStart: true, onLinked: release });
    // A pre-event refusal releases the admission too, without creating a run or a link.
    void started.started.then(release, release);
    await started.completed;
    await replyStateWrite(context, write, (await started.started).id, prior);
  } finally { release(); }
}

// Seeding a non-bridge thread stays refused: the values are planned as a node's output at a run's checkpoint
// (planStudioFork below), and no run means no checkpoint to plan from.
function noState(threadId: string): StudioProtocolError {
  return new StudioProtocolError("thread_has_no_state",
    `Thread ${threadId} has no run yet: update_state writes values as a node's output at a checkpoint of one of its runs. Start a run on it first`, 409, { threadId });
}

/** The thread's runs, in link order, when none is executing or waiting to start. */
async function idleThreadRuns(state: StudioServerState, threadId: string, allowEmpty = false): Promise<readonly string[]> {
  const runIds = await state.devStore.records.threads.runsOf(threadId);
  if (!allowEmpty && runIds.length === 0) throw noState(threadId);
  const busy = await busyRunsOf(state, threadId);
  if (busy.length > 0) {
    throw await threadBusyRefusal(state, threadId, busy);
  }
  return runIds;
}

/** A state write planned at a run (the state route's, or a decision's `update`): the fork it becomes and the node written as. */
export interface StudioStateWrite { readonly runId: string; readonly request: StudioThreadStateUpdate; readonly planned: StudioPlannedFork; readonly asNode: string; readonly prior?: ChatPrior }

/**
 * Plans `request` at `newest` (the thread's newest run) as the state route does, through the fork planner; throws its
 * refusals (404, 422 and 409). A named `checkpointId` the newest run lacks is looked for in the thread's other runs
 * (`runIds`, oldest first, as `threads.runsOf` lists them), newest first; one no run of the thread has is refused
 * 404 checkpoint_not_found, as the state read answers.
 */
export async function planStateWrite(
  state: StudioServerState, newest: string, request: StudioThreadStateUpdate, runIds: readonly string[] = [newest],
  /** A decision's `update` as the ordered (channel, value) pairs it was sent in, when a declared reducer channel is named twice. */
  ordered?: ReadonlyArray<readonly [string, JsonValue]>,
  /** Who accepted a changed graph, recorded on the new run when allowGraphChange is on; a token caller when unset. */
  by?: "studio_page" | "studio_token"
): Promise<StudioStateWrite> {
  const checkpointId = ownField(request, "checkpointId"), requestedNode = ownField(request, "asNode");
  const reason = ownField(request, "reason"), acknowledgeDrift = ownField(request, "acknowledgeDrift");
  const allowGraphChange = ownField(request, "allowGraphChange"), allowUnfingerprinted = ownField(request, "allowUnfingerprintedCheckpoint");
  const namespace = ownField(request, "checkpointNs");
  if (namespace !== undefined) return planChildStateWrite(state, request, namespace, checkpointId, runIds, by);
  let runId = newest;
  let parent = await readPlanningRunView(state, newest);
  if (checkpointId !== undefined && !parent.checkpoints.some((item) => item.id === checkpointId)) {
    for (const candidate of [...runIds].reverse()) {
      if (candidate === newest) continue;
      const view = await readPlanningRunView(state, candidate);
      if (view.checkpoints.some((item) => item.id === checkpointId)) { runId = candidate; parent = view; break; }
    }
  }
  const at = checkpointId !== undefined ? checkpointId : newestWritable(parent, requestedNode);
  if (at === undefined) {
    throw new StudioProtocolError("checkpoint_not_found", `Run ${runId} has no checkpoint after a step with a next step${requestedNode === undefined ? "" : ` where ${requestedNode} finished`}`,
      422, { runId, ...(requestedNode === undefined ? {} : { nodeId: requestedNode }) });
  }
  const checkpoint = parent.checkpoints.find((item) => item.id === at);
  if (checkpoint === undefined) throw new StudioProtocolError("checkpoint_not_found", `Run ${runId} has no checkpoint ${at}`, 404, { runId, checkpointId: at });
  const finished = parent.steps.filter((item) => item.superstep === checkpoint.superstep && item.status === "succeeded").map((item) => item.nodeId);
  const asNode = requestedNode ?? (finished.length === 1 ? finished[0] : undefined);
  if (asNode === undefined) {
    throw new StudioProtocolError("as_node_required", `Name the node the values are written as (asNode): one of ${finished.join(", ") || "none"}`, 422, { checkpointId: at, nodeIds: finished });
  }
  // Match the current graph used by planStudioFork, including drift acknowledged by the caller.
  const workflow = parent.entryId === null ? undefined : state.executions.get(parent.entryId)?.fixture.workflow;
  const declaration = workflow === undefined ? undefined : ownField(workflow, "state");
  const values = ownField(request, "values");
  const patch = values === undefined ? undefined : ownField(values, "messages");
  const projectedEdit = Array.isArray(patch) && !Object.hasOwn(declaration?.channels ?? {}, "messages");
  const hasTurns = hasChatTurns(checkpoint.state);
  // At a pre-answer checkpoint, a chat edit cannot be recorded even if its node output can hold a messages field.
  if (!hasTurns && projectedEdit && hasExplicitChatEdit(patch) && parent.entryId !== null && state.entries.get(parent.entryId)?.kind === "agent") {
    throw new StudioProtocolError("agent_messages_before_answer",
      "Cannot edit agent messages at a checkpoint before the agent answered. Call updateState with the message id and type from getState, without asNode or checkpoint.",
      422, { field: "values.messages", checkpointId: at });
  }
  // No values: the output core holds for `asNode` at this checkpoint is written back whole (a fork with a new checkpoint id).
  const held = values === undefined ? heldOutput(parent, at, asNode, finished) : undefined;
  let edited = request, messages = patch as JsonValue[];
  if (projectedEdit && hasTurns && holdsHidden(patch)) {
    // A message that comes back as the chat showed it, hidden parts and all, is the one that is there.
    const before = await priorChat(state, parent.threadId, runId), turns = addRunTurns(before.messages, checkpoint.state, before.scope);
    if (hidesAny(turns, state.secrets)) {
      messages = withKeptHidden("messages", patch, turns, state.secrets) as JsonValue[];
      edited = { ...request, values: { ...values, messages } };
    }
  }
  const planned = await planStudioFork(state, runId, {
    checkpointId: at, patch: held !== undefined ? held : statePatch(state, checkpoint.state, edited, asNode, declaration, ordered), ...(reason === undefined ? {} : { reason: reason }),
    ...(acknowledgeDrift === undefined ? {} : { acknowledgeDrift: acknowledgeDrift }),
    ...(allowGraphChange === true ? { allowGraphChange: true } : {}), ...(allowUnfingerprinted === true ? { allowUnfingerprintedCheckpoint: true } : {})
  }, undefined, undefined, by);
  if (!hasTurns) return { runId, request, planned, asNode };
  const prior = await priorChat(state, parent.threadId, runId);
  const edits = projectedEdit ? matchingChatEdits(addRunTurns(prior.messages, checkpoint.state, prior.scope), messages) : [];
  // Persist the input scope even for a no-values write; an edit's ancestors can be pruned later.
  const scope = chatInputScope(checkpoint.state, prior.scope) ?? prior.scope;
  return { runId, request, asNode, prior, planned: recordChatProjection(planned, edits, scope) };
}

// The last finished step carries the projected message edits and input scope into subsequent steps.
function recordChatProjection(planned: StudioPlannedFork, edits: JsonObject[], scope: string): StudioPlannedFork {
  const { core } = planned, { checkpoint } = core;
  const steps = checkpoint.state.steps;
  const step = Array.isArray(steps) ? [...steps].reverse().find(item => isJsonObject(item) && item.superstep === checkpoint.superstep && item.status === "succeeded") : undefined;
  if (!Array.isArray(steps) || !isJsonObject(step)) {
    throw new StudioProtocolError("checkpoint_not_forkable", "The checkpoint has no finished step to hold the message edit", 409, { checkpointId: core.fromCheckpointId });
  }
  const metadata = isJsonObject(step.metadata) ? step.metadata : {};
  const held = metadata[CHAT_EDITS];
  const byId = new Map((Array.isArray(held) ? held.filter(isJsonObject) : []).map(edit => [chatEditKey(edit), edit]));
  for (const edit of edits) byId.set(chatEditKey(edit), edit);
  const updated = { ...metadata, ...(edits.length === 0 ? {} : { [CHAT_EDITS]: [...byId.values()] }), [CHAT_SCOPE]: scope };
  const saved = { ...checkpoint, state: { ...checkpoint.state, steps: steps.map(item => item === step ? { ...step, metadata: updated } : item) } };
  return { ...planned, core: { ...core, checkpoint: saved,
    previousCheckpoints: core.previousCheckpoints.map(item => item.id === saved.id ? saved : item),
    previousSteps: core.previousSteps.map(item => item.superstep === checkpoint.superstep && item.nodeId === step.nodeId
      ? { ...item, metadata: { ...item.metadata, ...updated } } : item) } };
}

// The whole output core holds for `asNode` at checkpoint `at` (its `state.nodes[asNode]`, not a display copy), as a replace of
// that output by itself. A node that did not succeed at the checkpoint's step, or holds no output there, is as_node_required.
function heldOutput(parent: StudioRunView, at: string, asNode: string, finished: readonly string[]): StudioForkPatchOperation[] {
  const nodes = ownField(parent.checkpoints.find((item) => item.id === at)!.state, "nodes");
  const output = finished.includes(asNode) && isJsonObject(nodes) ? ownField(nodes, asNode) : undefined;
  if (output === undefined) {
    throw new StudioProtocolError("as_node_required", `Name the node whose output is written back (asNode): one of ${finished.join(", ") || "none"}`, 422, { checkpointId: at, nodeIds: finished });
  }
  return [{ nodeId: asNode, op: "replace", path: "", value: output }];
}

// The values as a patch: declared channel keys through their reducers, other keys added to `asNode`'s output. What the caller sends
// back as it was shown to them, hidden, is what the checkpoint holds there, or it is refused (kept-hidden.ts).
function statePatch(
  state: Pick<StudioServerState, "secrets">, held: StudioCheckpoint["state"], request: StudioThreadStateUpdate, asNode: string, declaration: { readonly channels?: object } | undefined,
  ordered?: ReadonlyArray<readonly [string, JsonValue]>
) {
  const channels = declaration === undefined ? {} : ownField(declaration, "channels") ?? {};
  const nodes: StudioForkPatchOperation[] = [];
  const updates: StudioForkStatePatchOperation[] = [];
  const repeated = ordered === undefined ? undefined : repeatedWithoutReducer(ordered, channels as Readonly<Record<string, unknown>>);
  if (repeated !== undefined) throw repeatedWithoutReducerRefusal(repeated);
  const entries = ordered ?? Object.entries(ownField(request, "values") ?? {});
  const { secrets } = state, hidden = entries.some(([key, value]) => key.includes(HIDDEN) || holdsHidden(value)) && hidesAny(held, secrets);
  const shared = objectAt(held, "state"), output = objectAt(objectAt(held, "nodes"), asNode);
  for (const [key, value] of entries) {
    if (Object.hasOwn(channels, key)) {
      // What a reducer adds, or the app's own takes, stood nowhere before. The one for messages puts each over the one with its id.
      const reducer = ownField((channels as Readonly<Record<string, { readonly reducer?: unknown }>>)[key]!, "reducer");
      const before = reducer === "last" || reducer === "merge" || reducer === "messages" ? ownField(shared, key) : undefined;
      updates.push({ channel: key, update: hidden ? withKeptHidden(key, value, before, secrets) : value });
    } else if (!hidden || !isKeptName(key, value, output, secrets)) {
      nodes.push({ nodeId: asNode, op: "add", path: `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`, value: hidden ? withKeptHidden(key, value, ownField(output, key), secrets) : value });
    }
  }
  return updates.length === 0 ? nodes : { nodes, state: updates };
}

function objectAt(value: JsonObject, key: string): JsonObject {
  const found = ownField(value, key);
  return found !== undefined && isJsonObject(found) ? found : {};
}

/**
 * A write into a subgraph (`checkpointNs`): the run of the thread whose parent checkpoint recorded the child checkpoint
 * `checkpointId` in that namespace (newest run first) is forked at that child, which resumes from the edit; core plans
 * it. A namespace below a direct child (`a:b`) reads the descendant's checkpoints from the child checkpoint store and forks
 * at its finished step, every level above seeded to continue from there. `asNode` defaults to the one child node that finished
 * in that checkpoint's step. With no `checkpointId` (LangGraph's update_state on a checkpoint config that carries only a
 * `checkpoint_ns`), the write lands on the newest writable child checkpoint of that namespace: one after a step that
 * schedules a next step, where `asNode` finished when named. A namespace with no such checkpoint is 404, and a map
 * namespace with several items needs the id to choose one.
 */
async function planChildStateWrite(
  state: StudioServerState, request: StudioThreadStateUpdate, namespace: string, namedId: string | undefined, runIds: readonly string[],
  by?: "studio_page" | "studio_token"
): Promise<StudioStateWrite> {
  const requestedNode = ownField(request, "asNode");
  if (namedId === undefined) await requireOneItem(state, namespace, runIds);
  // Without an id, a checkpoint that schedules a next step wins; a namespace whose child finished is written at its
  // last checkpoint, as LangGraph does, and the parent's next node runs on Continue.
  const matches: Array<{ readonly finished: boolean; readonly match: (checkpoint: StudioCheckpoint) => boolean }> = namedId === undefined
    ? [{ finished: false, match: (checkpoint) => writableChild(checkpoint, requestedNode) }, { finished: true, match: (checkpoint) => finishedChild(checkpoint, requestedNode) }]
    : [{ finished: false, match: (checkpoint) => checkpoint.id === namedId }];
  // Whether any run stored checkpoints for the deep namespace itself: then a miss is a missing checkpoint, not a wrong level.
  let stored = false;
  for (const { finished, match } of matches) for (const runId of [...runIds].reverse()) {
    const view = await readPlanningRunView(state, runId);
    if (namespace.includes(":")) {
      // Below a direct child the parent snapshots keep no history: the descendant's checkpoints are in the child checkpoint store.
      for (const child of await storedChildrenIn(state.devStore.childCheckpoints, view.checkpoints, namespace)) {
        stored = true;
        const found = namedId === undefined ? [...child.history].reverse().find(match) : child.history.find(match);
        if (found === undefined) continue;
        return planWrite(state, request, runId, view.entryId, found, found.id, namespace, child.levels, by);
      }
      continue;
    }
    for (const parent of [...view.checkpoints].reverse()) {
      for (const child of finished ? finishedChildrenIn(parent, namespace) : childrenIn(parent, namespace)) {
        const found = childCheckpoints(child).find((item) => match(item.checkpoint))?.checkpoint;
        if (found === undefined) continue;
        return planWrite(state, request, runId, view.entryId, found, found.id, namespace,
          [{ nodeId: child.node, ...(child.index === undefined ? {} : { itemIndex: child.index }), parentCheckpointId: parent.id }], by);
      }
    }
  }
  if (namedId === undefined && namespace.includes(":") && !stored && await recordsChild(state, namespace.split(":")[0]!, runIds)) {
    throw new StudioProtocolError("fork_child_level",
      `A write into a subgraph names one direct child (its parent node): ${namespace} is deeper. Write into ${namespace.split(":")[0]} instead`, 422,
      { checkpointNs: namespace, nodeId: namespace.split(":")[0]! });
  }
  if (namedId === undefined) {
    throw new StudioProtocolError("checkpoint_not_found", `No run of this thread recorded a writable checkpoint in namespace ${namespace}`, 404, { checkpointNs: namespace });
  }
  throw new StudioProtocolError("checkpoint_not_found", `No run of this thread recorded checkpoint ${namedId} in namespace ${namespace}`, 404,
    { checkpointId: namedId, checkpointNs: namespace });
}

// A child checkpoint a write can land on: after a step that schedules a next step (where `asNode` finished, when named).
function writableChild(checkpoint: StudioCheckpoint, asNode: string | undefined): boolean {
  if (checkpoint.phase !== "after_superstep" || checkpoint.nextNodeIds.length === 0) return false;
  if (asNode === undefined) return true;
  const steps = ownField(checkpoint.state, "steps");
  return Array.isArray(steps) && steps.some((step) => isJsonObject(step) && ownField(step, "nodeId") === asNode && ownField(step, "superstep") === checkpoint.superstep);
}

// A child checkpoint after a step that ended the child (no next step), where `asNode` finished when named.
function finishedChild(checkpoint: StudioCheckpoint, asNode: string | undefined): boolean {
  if (checkpoint.phase !== "after_superstep" || checkpoint.nextNodeIds.length !== 0) return false;
  if (asNode === undefined) return true;
  const steps = ownField(checkpoint.state, "steps");
  return Array.isArray(steps) && steps.some((step) => isJsonObject(step) && ownField(step, "nodeId") === asNode && ownField(step, "superstep") === checkpoint.superstep);
}

// Whether any run of the thread recorded a direct child of that name in a parent checkpoint.
async function recordsChild(state: StudioServerState, namespace: string, runIds: readonly string[]): Promise<boolean> {
  for (const runId of runIds) {
    if ((await readPlanningRunView(state, runId)).checkpoints.some((parent) => childrenIn(parent, namespace).length > 0)) return true;
  }
  return false;
}

// Without an id, a namespace of a map's items is ambiguous: the newest run's newest parent checkpoint decides.
async function requireOneItem(state: StudioServerState, namespace: string, runIds: readonly string[]): Promise<void> {
  for (const runId of [...runIds].reverse()) {
    const view = await readPlanningRunView(state, runId);
    for (const parent of [...view.checkpoints].reverse()) {
      const items = childrenIn(parent, namespace);
      if (items.length === 0) continue;
      if (items.length > 1 || items[0]!.index !== undefined) {
        throw new StudioProtocolError("invalid_request", `Namespace ${namespace} holds a map's items: name the child checkpoint (checkpointId) to write at`, 400, { field: "checkpointNs" });
      }
      return;
    }
  }
}

/** Plans the write into the child checkpoint `found`, addressed level by level from the run's own checkpoints. */
async function planWrite(
  state: StudioServerState, request: StudioThreadStateUpdate, runId: string, entryId: string | null, found: StudioCheckpoint,
  checkpointId: string, namespace: string, levels: readonly StoredLevel[], by?: "studio_page" | "studio_token"
): Promise<StudioStateWrite> {
  const steps = ownField(found.state, "steps");
  const finished = (Array.isArray(steps) ? steps : []).filter((step): step is JsonObject => isJsonObject(step)
    && ownField(step, "superstep") === found.superstep && ownField(step, "status") === "succeeded" && typeof ownField(step, "nodeId") === "string")
    .map((step) => ownField(step, "nodeId") as string);
  const asNode = ownField(request, "asNode") ?? (finished.length === 1 ? finished[0] : undefined);
  if (asNode === undefined) {
    throw new StudioProtocolError("as_node_required", `Name the child node the values are written as (asNode): one of ${finished.join(", ") || "none"}`, 422,
      { checkpointId, checkpointNs: namespace, nodeIds: finished });
  }
  const target = levels.reduceRight<StudioChildForkTarget | undefined>((inner, level) => ({ ...level, ...(inner === undefined ? {} : { child: inner }) }), undefined)!;
  // The channels the values go through are the deepest child workflow's own: walk the declared graph down the same levels.
  let childWorkflow: unknown = state.executions.get(entryId ?? "")?.fixture.workflow;
  for (const level of levels) {
    const nodes = typeof childWorkflow === "object" && childWorkflow !== null ? (childWorkflow as { nodes?: Array<{ id: string; config?: { workflow?: unknown } }> }).nodes : undefined;
    childWorkflow = nodes?.find((node) => node.id === level.nodeId)?.config?.workflow;
  }
  const declaration = typeof childWorkflow === "object" && childWorkflow !== null ? ownField(childWorkflow as { state?: { channels?: object } }, "state") : undefined;
  const reason = ownField(request, "reason"), acknowledgeDrift = ownField(request, "acknowledgeDrift");
  const allowGraphChange = ownField(request, "allowGraphChange"), allowUnfingerprinted = ownField(request, "allowUnfingerprintedCheckpoint");
  const requestedBreakpoints = ownField(request as { readonly breakpoints?: unknown }, "breakpoints");
  const planned = await planStudioFork(state, runId, {
    checkpointId, patch: statePatch(state, found.state, request, asNode, declaration), ...(reason === undefined ? {} : { reason }),
    ...(acknowledgeDrift === undefined ? {} : { acknowledgeDrift }),
    ...(requestedBreakpoints === undefined ? {} : { breakpoints: requestedBreakpoints as never }),
    ...(allowGraphChange === true ? { allowGraphChange: true } : {}), ...(allowUnfingerprinted === true ? { allowUnfingerprintedCheckpoint: true } : {})
  }, target, undefined, by);
  return { runId, request, planned, asNode };
}

/** Starts a planned write as a new run on the thread: paused at the edited checkpoint, or running on with `metadata` added. */
export async function startStateWrite(
  state: StudioServerState, write: Pick<StudioStateWrite, "runId" | "request" | "planned">, route: StudioRouteContext | undefined,
  options: { readonly pauseAtStart?: boolean; readonly metadata?: JsonObject; readonly inheritFrom?: string; readonly onLinked?: () => void }
): Promise<StudioExecution> {
  const { runId, request, planned } = write;
  const reason = ownField(request, "reason");
  const { devStore } = state;
  const lineage = studioLineage(devStore);
  const external = devStore.runStoreExternal;
  const forks = external ? devStore.forkRecords : undefined;
  if (external && forks === undefined) {
    throw new StudioProtocolError("storage_unavailable",
      'This custom run store cannot record a fork. Use the same database with `omega serve --run-store-url "$OMEGA_STUDIO_RUN_STORE_URL"`, then retry for a new run ID. If 501 `storage_unavailable` persists, give the parent run ID to the deployment operator. See /reference/cli/serve.',
      501, { runId });
  }
  const parentRoot = external ? await devStore.lineageRecords.rootOf(runId) : undefined;
  const input = { ...planned.core.input, ...(options.metadata === undefined ? {} : { metadata: { ...planned.core.input.metadata, ...options.metadata } }) };
  // A run that carries on for another takes its durability from the same store as the parent's link.
  const inherited = options.inheritFrom === undefined ? undefined : external
    ? await devStore.records.policies?.get(options.inheritFrom) : devStore.policies.get(options.inheritFrom);
  const durability = inherited?.durability ?? undefined;
  const execution = route === undefined ? restoreStudioAskHandleBinding(state, planned.execution, planned.threadId, undefined)
    : withStudioAskHandleBinding(route, planned.execution, planned.threadId);
  const askPrincipal = execution.askHandles?.userId;
  return startStudioExecution(execution, { kind: "fork", input, from: { ...planned.core, ...(options.pauseAtStart === true ? { pauseAtStart: true } : {}), ...(planned.allowUnfingerprintedCheckpoint === true ? { allowUnfingerprintedCheckpoint: true } : {}) }, ...(planned.breakpoints === undefined ? {} : { breakpoints: planned.breakpoints }) }, {
    ...(durability === undefined ? {} : { durability }),
    threadId: planned.threadId,
    onRunId: (id) => {
      const createdAt = new Date().toISOString();
      const link = { runId: id, threadId: planned.threadId, entryId: planned.entryId, createdAt };
      const record = {
        relation: "fork" as const, parentRunId: runId, parentCheckpointId: planned.plan.checkpointId, parentStep: planned.plan.step,
        rootRunId: parentRoot ?? lineage.rootOf(runId), editedNodeIds: planned.plan.editedNodeIds, inheritedNodeIds: planned.plan.inheritedNodeIds,
        reason: reason ?? null, createdAt
      };
      if (forks !== undefined) {
        const runtime = Object.hasOwn(execution, "runtime") ? execution.runtime : undefined;
        // The link and the authority that a peer reads on Continue commit together. Inherit start options, not the parent's principal.
        const policy = inherited === undefined && askPrincipal === undefined ? undefined : {
          runId: id, createdAt, ...(inherited === undefined ? {} : inheritedStudioRunOptions(inherited)),
          ...(askPrincipal === undefined ? {} : { askPrincipal })
        };
        return forks.recordFork({ link, lineage: record, ...(policy === undefined ? {} : { policy }),
          ...(options.inheritFrom === undefined ? {} : { inheritWebhookFrom: options.inheritFrom }),
          ...(runtime === undefined ? {} : { runtime }) }).then(() => {
          if (policy !== undefined) devStore.policies.set(policy);
          options.onLinked?.();
        });
      }
      // A run that carries on for another keeps its webhook and start policy, the webhook first.
      if (options.inheritFrom !== undefined) devStore.policies.inherit(options.inheritFrom, id, createdAt);
      devStore.threads.link(link);
      if (askPrincipal !== undefined) devStore.policies.set({ ...devStore.policies.get(id), runId: id, askPrincipal, createdAt });
      lineage.record(id, record);
      options.onLinked?.();
    }
  });
}

async function replyStateWrite(context: StudioRouteContext, { runId, request, planned, asNode }: StudioStateWrite, newRunId: string, prior?: ChatPrior): Promise<void> {
  const { reply, state } = context;
  const run = await readRunView(state, newRunId);
  const receipt = await state.controls.receipts.append({
    action: "run.fork", operationId: "updateThreadState", runId: run.id, threadId: planned.threadId, actor: studioReceiptActor(context),
    summary: `Updated the state at step ${planned.plan.step}: ${asNode}`,
    detail: {
      kind: "update_state", parentRunId: runId, checkpointId: planned.plan.checkpointId, step: planned.plan.step, asNode, keys: Object.keys(ownField(request, "values") ?? {}),
      reason: ownField(request, "reason") ?? null, status: run.status, planHash: `sha256:${createHash("sha256").update(canonicalJson(planned.plan)).digest("hex")}`
    }
  });
  const result: StudioThreadStateUpdateResult = { run, plan: planned.plan, state: runState(run, prior) };
  reply.json(201, result, { location: `/studio/v1/runs/${encodeURIComponent(run.id)}`, [STUDIO_RECEIPT_HEADER]: receipt.id });
}

function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** The newest checkpoint after a step that schedules a next step (where `asNode` finished, when named). */
function newestWritable(run: StudioRunView, asNode: string | undefined): string | undefined {
  return run.checkpoints.filter((item) => item.phase === "after_superstep" && item.nextNodeIds.length > 0
    && (asNode === undefined || run.steps.some((step) => step.nodeId === asNode && step.superstep === item.superstep))).at(-1)?.id;
}
