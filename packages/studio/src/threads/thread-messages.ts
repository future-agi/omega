// The chat `messages` a thread's earlier runs made (chat-messages-state.ts), so a thread's state keeps the whole conversation as
// LangGraph's add_messages does. A run follows the conversation it continues from:
//   - a run that edits an earlier run (update_state, a fork) replays that run, so it follows the conversation before it;
//   - a run started from a checkpoint of an earlier run (a thread state seed) follows the conversation as it stood at that checkpoint;
//   - any other run follows the run linked before it.
import { isJsonObject, StudioProtocolError, type JsonValue, type StudioRunView } from "@omega/studio-protocol";
import { runRow } from "../runs/run-row.js";
import type { StudioServerState } from "../routes/route.js";
import { addRunTurns, hasChatTurns } from "../chat-messages-state.js";
import { publicCheckpointState } from "../checkpoint-public-state.js";
import { ownField } from "../own-fields.js";
import { isRunMaskRefusal } from "../runs/run-masks.js";
import { readRunView } from "./run-views.js";

/** The conversation a run continues from, and the id its generated message ids carry (an edit of a run keeps that run's). */
export interface ChatPrior {
  readonly messages: readonly JsonValue[];
  readonly scope: string;
}

/**
 * How a new run reads the conversation it is given: at most `limit` runs back, as they are stored, and only the turns after the
 * last run this server may not show (runs/run-masks.ts), which `refused` is told. Without it a refused run is the reader's error.
 */
export interface ChatHistoryRead {
  readonly limit: number;
  readonly refused: (runId: string, reason: string) => void;
}

const NONE: readonly JsonValue[] = [];

const isMissingRun = (error: unknown): boolean => error instanceof StudioProtocolError && error.code === "not_found";

/** One earlier run of a history; undefined when this server may not show it. */
async function historyView(state: StudioServerState, runId: string, history: ChatHistoryRead): Promise<StudioRunView | undefined> {
  try { return await readRunView(state, runId, "seed"); }
  catch (error) {
    if (!isRunMaskRefusal(error)) throw error;
    history.refused(runId, error.message);
    return undefined;
  }
}

const lastCheckpointOf = (view: StudioRunView) => view.checkpoints.find((item) => item.id === view.lastCheckpointId) ?? view.checkpoints.at(-1);

/** Whether `view`'s own state has chat turns: a run with none reads no other run. */
export const hasChat = (view: StudioRunView): boolean => hasChatTurns(publicCheckpointState(lastCheckpointOf(view)?.state));

/** The conversation before `view`, read only when `view`'s own state has chat turns. */
export async function priorFor(state: StudioServerState, view: StudioRunView, checkpoint = lastCheckpointOf(view)): Promise<ChatPrior> {
  return hasChatTurns(publicCheckpointState(checkpoint?.state)) ? await priorChat(state, view.threadId, view.id) : { messages: NONE, scope: view.id };
}

/** The conversation before one run of the thread (an empty one for a run the thread does not hold). */
export async function priorChat(state: StudioServerState, threadId: string | null | undefined, runId: string, history?: ChatHistoryRead): Promise<ChatPrior> {
  if (threadId === null || threadId === undefined) return { messages: NONE, scope: runId };
  return (await collectPriors(state, threadId, runId, true, history)).get(runId) ?? { messages: NONE, scope: runId };
}

/** The conversation a new run is given after one run of the thread, or after one of its checkpoints. */
export async function chatAfter(state: StudioServerState, threadId: string, runId: string, history: ChatHistoryRead, checkpointId?: string): Promise<readonly JsonValue[]> {
  const before = await priorChat(state, threadId, runId, history);
  let view: StudioRunView | undefined;
  try { view = await historyView(state, runId, history); }
  catch (error) {
    if (!isMissingRun(error) || checkpointId !== undefined) throw error;
    return before.messages;
  }
  if (view === undefined) return NONE;
  const at = view.checkpoints.find((item) => item.id === checkpointId) ?? lastCheckpointOf(view);
  return addRunTurns(before.messages, publicCheckpointState(at?.state), before.scope);
}

/**
 * The conversation before each run of a thread, in one pass over the runs in the order they were linked (up to `through` when given):
 * each run is read once. A missing run adds no turns; other read errors reach the caller.
 */
export async function threadChatPriors(state: StudioServerState, threadId: string, through?: string): Promise<Map<string, ChatPrior>> {
  return collectPriors(state, threadId, through, false);
}

async function collectPriors(state: StudioServerState, threadId: string, through: string | undefined, targeted: boolean, history?: ChatHistoryRead): Promise<Map<string, ChatPrior>> {
  const priors = new Map<string, ChatPrior>();
  const { threads, policies: remotePolicies } = state.devStore.records;
  const ids = await threads.runsOf(threadId);
  const positions = new Map(ids.map((id, i) => [id, i]));
  const end = through === undefined ? ids.length - 1 : positions.get(through);
  if (end === undefined) return priors;
  const lineage = state.devStore.lineageRecords, limit = history?.limit ?? Infinity;
  const invalidSource = (runId: string) => new StudioProtocolError("invalid_run", "The conversation source is not an earlier checkpoint of this thread", 409, { threadId, runId });
  const sources = new Map<string, { id?: string; edit?: boolean; checkpoint?: string }>();
  // Follow the requested turn backwards. A branch can skip intervening turns entirely.
  for (let i = end; i >= 0 && sources.size < limit;) {
    const id = ids[i]!;
    const edit = await lineage.get(id);
    let source: { id?: string; edit?: boolean; checkpoint?: string } = i > 0 ? { id: ids[i - 1]! } : {};
    if (edit?.relation === "fork" || edit?.relation === "replay") source = { id: edit.parentRunId, edit: true };
    else {
      // The shape of caller-supplied metadata is not evidence of an admitted checkpoint seed.
      const policy = remotePolicies === undefined ? state.devStore.policies.get(id) : await remotePolicies.get(id);
      if (policy !== undefined && ownField(policy, "threadStateSeeded") === true) {
        const input = (await runRow(state.devStore.runStore.index, id))?.input;
        const metadata = input === undefined ? undefined : ownField(input, "metadata");
        const seed = metadata === undefined ? undefined : ownField(metadata, "threadState");
        if (isJsonObject(seed)) {
          const from = ownField(seed, "runId"), checkpoint = ownField(seed, "checkpointId");
          if (from === null && checkpoint === null) source = {};
          else if (typeof from === "string" && typeof checkpoint === "string") source = { id: from, checkpoint };
        }
      }
    }
    const parent = source.id === undefined ? undefined : positions.get(source.id);
    if ((parent !== undefined && parent >= i) || (source.id !== undefined && parent === undefined && await threads.linkOf(source.id) !== undefined)) throw invalidSource(id);
    sources.set(id, source);
    i = targeted ? parent ?? -1 : i - 1;
  }

  const views = new Map<string, StudioRunView | undefined>();
  for (const [id, source] of [...sources].reverse()) {
    const before = source.id === undefined ? undefined : priors.get(source.id);
    if (source.edit || before === undefined || source.id === undefined) {
      // Pruning unlinks a source; retained turns start at the edge of the retained history.
      priors.set(id, source.edit && before !== undefined ? before : { messages: NONE, scope: source.edit ? source.id! : id });
      continue;
    }
    if (!views.has(source.id)) {
      try {
        const read = history === undefined ? await readRunView(state, source.id) : await historyView(state, source.id, history);
        if (read === undefined) { priors.set(id, { messages: NONE, scope: id }); continue; }
        views.set(source.id, read);
      }
      catch (error) {
        if (!isMissingRun(error) || source.checkpoint !== undefined) throw error;
        views.set(source.id, undefined);
      }
    }
    const view = views.get(source.id);
    const at = view === undefined ? undefined : source.checkpoint === undefined ? lastCheckpointOf(view) : view.checkpoints.find(item => item.id === source.checkpoint);
    if (source.checkpoint !== undefined && at === undefined) throw invalidSource(id);
    priors.set(id, { messages: addRunTurns(before.messages, publicCheckpointState(at?.state), before.scope), scope: id });
  }
  return priors;
}
