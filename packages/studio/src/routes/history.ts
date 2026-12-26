// `/studio/v1` history: a run's checkpoints and a thread's (across its runs), NEWEST FIRST, a page at a time
// (`limit`, default 20; `before`: the last checkpoint id of the previous page). A thread's history also takes
// `checkpoint` (start at that checkpoint, inclusive) and `metadata` (keep the items whose metadata matches), and
// gives each item metadata: see threadHistoryMetadata.

import { canonicalJson } from "@omega/core";
import {
  parseStudioThreadHistoryBody, parseStudioThreadHistoryQuery, StudioProtocolError, STUDIO_HISTORY_ORDER,
  type JsonObject, type StudioCheckpointState, type StudioThreadHistoryQuery, type StudioHistoryPage
} from "@omega/studio-protocol";
import { BRIDGE_ENTRY_KIND, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { runRow } from "../runs/run-row.js";
import { parseJsonBody, readBody } from "../http/body.js";
import { bridgeNamespaceItem, readBridgeNamespace } from "../threads/bridge-subgraph-read.js";
import { historyPage, runCheckpoints } from "../threads/history-view.js";
import { hasChat, priorFor, threadChatPriors, type ChatPrior } from "../threads/thread-messages.js";
import { NATIVE_HISTORY_MAX_ROWS, readNativeHistory, withNativeHistory } from "../threads/bridge-native-state.js";
import { childCheckpoints, childrenIn } from "../threads/subgraph-state.js";
import { storedChildrenIn } from "../threads/stored-subgraphs.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { filterNamesServerOwnedKey, isServerOwnedMetadataKey } from "../threads/server-owned-metadata.js";
import { threadHistoryPlace } from "../threads/thread-head.js";
import { readRunView } from "../threads/run-views.js";
import { reviewerNotesForThread } from "../content-lane/reviewer-notes.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "./route.js";
import { runIdOf } from "./runs.js";
import { threadIdOf } from "./threads.js";

async function threadHistory(context: StudioRouteContext): Promise<void> {
  await answerThreadHistory(context, () => parseStudioThreadHistoryQuery(context.url.searchParams));
}

/** POST: LangGraph's get_history body, parsed onto the same query and answered by the same handler as GET. */
async function postThreadHistory(context: StudioRouteContext): Promise<void> {
  const threadId = threadIdOf(context);
  await threadFromRecords(context.state, threadId);
  const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
  await answerThreadHistory(context, () => parseStudioThreadHistoryBody(body, threadId));
}

async function answerThreadHistory(context: StudioRouteContext, parseQuery: () => StudioThreadHistoryQuery): Promise<void> {
  const thread = await threadFromRecords(context.state, threadIdOf(context));
  const query = parseQuery();
  const notes = await reviewerNotesForThread(context.state, { threadId: thread.id });
  // A bridge thread is detected as thread copy does: by the entry, or by a run's workflow when the entry was removed or renamed.
  const runIds = await context.state.devStore.records.threads.runsOf(thread.id);
  let bridge = thread.entryId !== null && context.state.entries.get(thread.entryId)?.kind === BRIDGE_ENTRY_KIND;
  for (const id of runIds) {
    if (bridge) break;
    const row = await runRow(context.state.devStore.runStore.index, id);
    bridge = row !== undefined && isBridgeWorkflow(row.workflow);
  }
  // A namespace of a bridge thread is read from its LangGraph graph (below); a metadata or checkpoint filter beside it stays refused.
  const namespace = query.checkpointNs;
  const native = bridge && namespace !== undefined ? await readBridgeNamespace(context.state, thread.id, namespace) : undefined;
  if (bridge && namespace !== undefined) {
    for (const name of native === undefined ? ["checkpointNs"] as const : ["metadata", "checkpoint"] as const) {
      if (query[name] !== undefined) {
        throw new StudioProtocolError("invalid_request",
          `${name} is not supported on a thread of a LangGraph bridge entry or with a LangGraph bridge run: its history records no checkpoint metadata`, 400,
          { field: name, parameter: name });
      }
    }
  }
  const items: StudioCheckpointState[] = [];
  const owns: JsonObject[] = [];
  // Each run's chat turns follow the runs before it: one pass over the thread, read when a run has chat turns.
  let priors: Map<string, ChatPrior> | undefined;
  /** The runs that edited a bridge thread's state, and whether the edit stands beside the thread's own state. */
  const edits = new Map<string, boolean>();
  if (native !== undefined) {
    // Newest first, as the graph lists them; the metadata is the native keys only (the graph keeps no run metadata).
    for (const checkpoint of native.checkpoints) {
      const item = bridgeNamespaceItem(native, checkpoint, namespace!);
      items.push({ ...item, metadata: threadHistoryMetadata(item, {}) });
    }
  }
  for (const runId of native !== undefined ? [] : [...runIds].reverse()) {
    const own = await runStartMetadata(context.state, runId);
    const view = await readRunView(context.state, runId);
    const place = bridge ? threadHistoryPlace(view) : "run";
    if (place !== "run") edits.set(runId, place === "beside");
    if (namespace === undefined) {
      for (const item of runCheckpoints(view, hasChat(view) ? (priors ??= await threadChatPriors(context.state, thread.id)).get(runId) : undefined)) {
        items.push({ ...item, metadata: threadHistoryMetadata(item, own) });
        owns.push(own);
      }
      continue;
    }
    // A namespace's child checkpoints, as the parent checkpoints recorded them (newest parent first): a child waiting
    // across several parent checkpoints is listed once, at its newest record.
    const seen = new Set(items.map((item) => item.checkpoint.id));
    for (const parent of [...view.checkpoints].reverse()) {
      for (const child of childrenIn(parent, namespace)) {
        for (const { checkpoint } of childCheckpoints(child)) {
          if (seen.has(checkpoint.id)) continue;
          seen.add(checkpoint.id);
          const item: StudioCheckpointState = { runId: child.runId, threadId: thread.id, checkpoint };
          items.push({ ...item, metadata: threadHistoryMetadata(item, own), checkpointNs: namespace });
          owns.push(own);
        }
      }
    }
    // Below a direct child the parent snapshots keep no history: the descendant's finished-step checkpoints come from the store.
    if (namespace.includes(":")) {
      for (const child of await storedChildrenIn(context.state.devStore.childCheckpoints, view.checkpoints, namespace)) {
        notes?.readResults(child.history);
        const history = notes?.redact(child.history) ?? child.history;
        for (const checkpoint of [...history].reverse()) {
          if (seen.has(checkpoint.id)) continue;
          seen.add(checkpoint.id);
          const item: StudioCheckpointState = { runId: child.runId, threadId: thread.id, checkpoint };
          items.push({ ...item, metadata: threadHistoryMetadata(item, own), checkpointNs: namespace });
          owns.push(own);
        }
      }
    }
  }
  // An edit is a run of its own, and the run that waited then goes on after it: newest first is by when each checkpoint was made, as in
  // the graph's own history (a stable sort keeps a run's order between equal times). The first item is the thread's state now, so an
  // edit beside that state never is the first.
  if (namespace === undefined && edits.size > 0) {
    const order = items.map((item, index) => ({ item, own: owns[index]! }))
      .sort((left, right) => right.item.checkpoint.createdAt.localeCompare(left.item.checkpoint.createdAt));
    const head = order.findIndex(({ item }) => edits.get(item.runId) !== true);
    if (head > 0) order.unshift(...order.splice(head, 1));
    order.forEach(({ item, own }, index) => { items[index] = item; owns[index] = own; });
  }
  const filter = query.metadata;
  // A filter naming a server-owned key matches nothing, whatever the item's metadata holds.
  const none = filterNamesServerOwnedKey(filter);
  // A bridge thread filtered by metadata or checkpoint reads the native rows of every item first (the filter is native
  // parity: see bridgeFilterMetadata); otherwise only the page's items get `native`.
  const filtered = bridge && !none && (filter !== undefined || query.checkpoint !== undefined);
  let source = items;
  let matchable: readonly JsonObject[] = items.map((item) => item.metadata!);
  if (filtered) {
    const read = await readNativeHistory(context.state, thread, items);
    if (read.refused === "busy") {
      throw new StudioProtocolError("thread_busy", "the thread's LangGraph process is busy: its native history cannot be read to filter now", 409, { threadId: thread.id });
    }
    if (read.refused === "failed") {
      throw new StudioProtocolError("run_failed", "the thread's LangGraph process could not be reached to read its native history", 502, { threadId: thread.id });
    }
    if (read.bounded) {
      throw new StudioProtocolError("invalid_request",
        `a metadata or checkpoint filter on a LangGraph bridge thread reaches the newest ${NATIVE_HISTORY_MAX_ROWS} native checkpoints; this history is longer`, 400,
        { field: filter !== undefined ? "metadata" : "checkpoint", parameter: filter !== undefined ? "metadata" : "checkpoint", maxRows: NATIVE_HISTORY_MAX_ROWS });
    }
    source = read.items;
    matchable = source.map((item, index) => bridgeFilterMetadata(item, owns[index]!));
  }
  // Parent records hold their children's checkpoints in record order, and map items one block per item: newest first is
  // by when each child checkpoint was made (a stable sort keeps the record order between equal times). A namespace read
  // is not a bridge read, so `owns` is not consulted for these items.
  if (namespace !== undefined && native === undefined) items.sort((left, right) => right.checkpoint.createdAt.localeCompare(left.checkpoint.createdAt));
  let start = 0;
  if (query.checkpoint !== undefined && filtered) {
    // The native root checkpoint id (checkpoint_ns "" only), as LangGraph's get_state_history config: applied before before and limit.
    const index = source.findIndex((item) => item.native?.checkpoint?.checkpoint_id === query.checkpoint && item.native?.checkpoint?.checkpoint_ns === "");
    if (index < 0) {
      throw new StudioProtocolError("checkpoint_not_found", `checkpoint names no native checkpoint in this history: ${query.checkpoint}`, 404,
        { threadId: thread.id, checkpointId: query.checkpoint });
    }
    start = index;
  } else {
    const cursor = query.before ?? query.checkpoint;
    if (cursor !== undefined) {
      const index = items.findIndex((item) => item.checkpoint.id === cursor);
      if (index < 0) {
        const name = query.before === undefined ? "checkpoint" : "before";
        throw new StudioProtocolError("checkpoint_not_found", `${name} names no checkpoint in this history: ${cursor}`, 404,
          { threadId: thread.id, checkpointId: cursor });
      }
      start = query.before === undefined ? index : index + 1;
    }
  }
  const tail: StudioCheckpointState[] = none ? [] : source.filter((_, index) => index >= start
    && (filter === undefined || metadataMatches(matchable[index]!, filter)));
  const page = tail.slice(0, query.limit);
  // Python LangGraph bridge threads: native ThreadState on the page's mapped items (one bridge read for the page; already read when filtered).
  const result: StudioHistoryPage = {
    order: STUDIO_HISTORY_ORDER, items: filtered ? page : await withNativeHistory(context.state, thread, page), before: tail.length > query.limit ? page.at(-1)!.checkpoint.id : null
  };
  context.reply.json(200, notes === undefined || notes.forms().length === 0 ? result : { ...result, items: result.items.map((item) => {
    const { metadata, ...rest } = item;
    if (metadata === undefined) return notes.redact(rest);
    // The envelope fields are generated by the history projection, not part of the published start metadata.
    const { source, step, run_id, ...published } = metadata;
    return { ...notes.redact(rest), metadata: { ...notes.redactContent(published), source, step, run_id } };
  }) });
}

/**
 * A thread history item's metadata: `source` ("input" for the initial boundary at superstep -1, "loop" for every
 * other checkpoint), `step` (the superstep) and `run_id`, over the run's own start metadata (the checkpoint's three
 * keys win). Metadata the item already carries is kept; only its missing keys are added.
 */
function threadHistoryMetadata(item: StudioCheckpointState, own: JsonObject): JsonObject {
  const { checkpoint } = item;
  return {
    ...own,
    source: checkpoint.superstep === -1 ? "input" : "loop", step: checkpoint.superstep, run_id: item.runId,
    ...(item.metadata ?? {})
  };
}

/**
 * What a metadata filter sees of a bridge thread's item: native LangGraph checkpoint metadata is {source, step, parents}
 * merged with the run's config metadata, so it is the item's native.metadata (the bridge protocol's allowed keys only) over
 * the run's own start metadata without the server-owned keys (`own`). Nothing else the child recorded is matchable; an
 * item with no native row (a Studio run boundary) has only the run's.
 */
function bridgeFilterMetadata(item: StudioCheckpointState, own: JsonObject): JsonObject {
  const merged: JsonObject = { ...own };
  for (const [key, value] of Object.entries(item.native?.metadata ?? {})) {
    if (!isServerOwnedMetadataKey(key)) Object.defineProperty(merged, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return merged;
}

/** The top-level keys of the metadata a run was started with, without the server-owned ones. */
async function runStartMetadata(state: StudioServerState, runId: string): Promise<JsonObject> {
  // The write-once start record, so a resume's added keys stay off earlier checkpoints; runs recorded before it (and
  // forks, which inherit their input) fall back to the run's input.
  const entry = await runRow(state.devStore.runStore.index, runId);
  const metadata = (entry !== undefined && Object.hasOwn(entry, "startMetadata") ? entry.startMetadata : undefined)
    ?? entry?.input.metadata ?? (await state.devStore.runs.get(runId))?.input?.metadata;
  const own: JsonObject = {};
  if (metadata === undefined) return own;
  for (const key of Object.keys(metadata)) {
    if (isServerOwnedMetadataKey(key)) continue;
    Object.defineProperty(own, key, { value: metadata[key], enumerable: true, writable: true, configurable: true });
  }
  return own;
}

/** Every filter key is an own key of the metadata with a canonically equal JSON value. */
function metadataMatches(metadata: JsonObject, filter: JsonObject): boolean {
  return Object.keys(filter).every((key) => Object.hasOwn(metadata, key) && canonicalJson(metadata[key]!) === canonicalJson(filter[key]!));
}

export const historyRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/runs/{runId}/checkpoints", group: "api", operationId: "listRunCheckpoints",
    handle: async (context) => {
      const view = await readRunView(context.state, runIdOf(context));
      context.reply.json(200, historyPage(runCheckpoints(view, await priorFor(context.state, view)), context.url.searchParams));
    }
  },
  { method: "GET", path: "/studio/v1/threads/{threadId}/history", group: "api", operationId: "getThreadHistory", handle: threadHistory },
  { method: "POST", path: "/studio/v1/threads/{threadId}/history", group: "api", operationId: "queryThreadHistory", handle: postThreadHistory }
];
