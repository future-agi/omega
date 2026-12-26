// A run that was cut off after its question had been answered: one concern. The answer is kept with the run, but only the
// graph's own thread can tell whether the graph has used it. The question still waits there: a Continue sends the answer once
// more, and the step that asked starts again. The step has ended, or another question waits by now: the graph goes on from
// where its thread is, and nothing is answered a second time. What the thread cannot show is no reason to send an answer.
import type { AgentWorkflowCheckpoint, AgentWorkflowRunInput, JsonObject } from "@omega/core";
import type {
  BridgePendingInterruptsResult,
  BridgeThreadHistoryApp,
} from "@omega/studio-adapter-bridge";
import type { StudioContinueRequest } from "@omega/studio-protocol";
import { readRunInterruptRows } from "../calls/tool-waits.js";
import {
  isLangGraphBridge,
  isLangGraphCommandKey,
  recordedLangGraphAnswers,
} from "../interrupts/langgraph-pause.js";
import { newestNativeHead } from "../interrupts/native-question.js";
import { ownField } from "../own-fields.js";
import type { StudioRunIndexEntry } from "./run-index.js";

/** A question whose answer was on its way when its run was cut off. */
export interface CutOffAnswer {
  /** The checkpoint the run waited at. */
  readonly checkpoint: AgentWorkflowCheckpoint;
  /** The thread's own checkpoint at which the graph asked. */
  readonly askedAt: string;
  /** The keys of what was sent: the answers, and a command's update or goto beside them. */
  readonly keys: readonly string[];
}

/** What the thread shows as open now. */
type ThreadNow = Extract<
  BridgePendingInterruptsResult,
  { readonly interruptIds: readonly string[] }
>;

const ID_KEY = "langgraph:id:";
/** How many steps of the thread are read to show that it came from the question: a few, then as many as one read can give. */
const STEPS = [8, 100];

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The thread's own checkpoint that a recorded one stands for. A pause stands for none. */
function threadCheckpointOf(checkpoint: AgentWorkflowCheckpoint): string | undefined {
  const bridge = ownField(checkpoint.state, "bridge");
  const sdk = isObject(bridge) ? ownField(bridge, "sdkCheckpoint") : undefined;
  if (!isObject(sdk) || ownField(sdk, "checkpointNs") !== "") return undefined;
  const id = ownField(sdk, "checkpointId");
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * The newest checkpoint of a run that can go on. An attempt that was stopped, by a restart or Ctrl+C, can end with one more, `failed`: it
 * stands for no step of the graph, and a run of a Python graph that was cut off goes on from the step before it.
 */
export function newestStep(entry: StudioRunIndexEntry): AgentWorkflowCheckpoint | undefined {
  const newest = entry.checkpoints.at(-1);
  if (entry.status !== "interrupted" || !isLangGraphBridge(entry.workflow)) return newest;
  return [...entry.checkpoints].reverse().find(({ phase }) => phase !== "failed") ?? newest;
}

/** The answer an interrupted run was cut off with, as long as the run has recorded no step of the graph behind the question. */
export function cutOffAnswer(entry: StudioRunIndexEntry): CutOffAnswer | undefined {
  const { metadata } = entry.input;
  if (entry.status !== "interrupted" || !isLangGraphBridge(entry.workflow)) return undefined;
  if (metadata === undefined || ownField(metadata, "studioBridgeStateEdit") !== undefined)
    return undefined;
  const at = entry.checkpoints.findIndex(
    ({ id, phase }) => phase === "waiting" && recordedLangGraphAnswers(metadata, id) !== undefined,
  );
  const checkpoint = entry.checkpoints[at];
  if (checkpoint === undefined) return undefined;
  const askedAt = newestNativeHead(entry.checkpoints, checkpoint.id, threadCheckpointOf);
  const later = entry.checkpoints.slice(at + 1).filter(({ phase }) => phase !== "failed");
  if (askedAt === undefined || later.some((item) => threadCheckpointOf(item) !== askedAt))
    return undefined;
  return { checkpoint, askedAt, keys: recordedLangGraphAnswers(metadata, checkpoint.id) ?? [] };
}

/**
 * What of a cut-off answer the graph has not used, by its keys: that is sent once more. Empty when the graph has used it all and goes
 * on from where its thread is. Undefined when the thread does not show which of the two it is: then nothing may be sent.
 */
export async function answersToSend(
  app: BridgeThreadHistoryApp,
  cut: CutOffAnswer,
  threadId: string,
  now: ThreadNow,
): Promise<readonly string[] | undefined> {
  if (now.checkpointId !== cut.askedAt)
    return (await cameFrom(app, threadId, now.checkpointId, cut.askedAt)) ? [] : undefined;
  // An answer without LangGraph's id says only that some question was answered here, not which.
  if (cut.keys.some((key) => !key.startsWith(ID_KEY) && !isLangGraphCommandKey(key)))
    return undefined;
  return cut.keys.filter((key) =>
    isLangGraphCommandKey(key)
      ? // The thread keeps an update or a goto from the moment it takes the command: sent again, it would count twice.
        !Object.hasOwn(now, "commandKept")
      : now.interruptIds.includes(key.slice(ID_KEY.length)),
  );
}

/** Where an interrupted run stopped: the newest step it recorded, and the thread's checkpoint there. None at a question, nor for an edit. */
function stoppedAt(entry: StudioRunIndexEntry) {
  const last = newestStep(entry);
  if (entry.status !== "interrupted" || !isLangGraphBridge(entry.workflow)) return undefined;
  if (last === undefined || last.phase === "waiting") return undefined;
  const { metadata } = entry.input;
  if (metadata !== undefined && ownField(metadata, "studioBridgeStateEdit") !== undefined)
    return undefined;
  const at = newestNativeHead(entry.checkpoints, last.id, threadCheckpointOf);
  return at === undefined ? undefined : { last, at };
}

/**
 * Whether the graph had come to its end, where the thread still stands, and only the end of the run was not written: the server was gone.
 * A run without an input gives the values of the thread then, and no step runs again.
 */
export function endNotRecorded(entry: StudioRunIndexEntry, now: ThreadNow): boolean {
  const stopped = stoppedAt(entry);
  if (stopped === undefined || stopped.last.phase !== "finished") return false;
  return stopped.at === now.checkpointId && now.interruptIds.length === 0;
}

/**
 * Whether the thread asks something that an interrupted run did not record: it was cut off before, as while another step still worked. Nobody
 * can answer that question. The graph asks it again when it goes on from where the thread is, and nothing is answered by that.
 */
export async function asksUnrecorded(
  app: BridgeThreadHistoryApp,
  entry: StudioRunIndexEntry,
  threadId: string,
  now: ThreadNow,
): Promise<boolean> {
  const at = stoppedAt(entry)?.at;
  if (at === undefined) return false;
  return at === now.checkpointId || cameFrom(app, threadId, now.checkpointId, at);
}

/** Whether the thread's checkpoint `from` came from `to`, by the parents the thread itself names. */
async function cameFrom(
  app: BridgeThreadHistoryApp,
  threadId: string,
  from: string | null,
  to: string,
): Promise<boolean> {
  for (const steps of STEPS) {
    const read = await app.readBridgeHistory?.(threadId, steps);
    if (read?.status !== "ok") return false;
    const parents = new Map(
      read.checkpoints.map((item) => [item.checkpoint_id, item.parent_checkpoint_id]),
    );
    let at: string | null | undefined = from;
    while (typeof at === "string") {
      if (at === to) return true;
      const parent = parents.get(at);
      parents.delete(at);
      at = parent;
    }
  }
  return false;
}

/** What a Continue sends of a cut-off answer: its keys, and the answers that a person has given to them since. */
interface ContinuedCut {
  readonly keys: readonly string[];
  readonly newest: JsonObject;
}

/** By the Continue's request: its route has read the thread, and the claim (continue.ts) goes by it. */
export const continuedCuts = new WeakMap<StudioContinueRequest, ContinuedCut>();

/**
 * Remembers what `request` sends. An answer can have been given anew after the cut, and that attempt cut off as well: the run's own record
 * holds the first one then, and the question's row the one that a person gave last.
 */
export async function rememberCut(
  request: StudioContinueRequest,
  entry: StudioRunIndexEntry,
  keys: readonly string[],
  interrupts: Parameters<typeof readRunInterruptRows>[0],
): Promise<void> {
  const asked = cutOffAnswer(entry)?.checkpoint.id;
  const newest: JsonObject = {};
  for (const row of keys.length === 0 ? [] : await readRunInterruptRows(interrupts, entry.id))
    if (
      row.checkpointId === asked &&
      keys.includes(row.key) &&
      row.resolution?.decision === "answer"
    )
      newest[row.key] = row.resolution.answer;
  continuedCuts.set(request, { keys, newest });
}

/** The run's input with those answers in the place of the ones it recorded. */
export function withNewestAnswers(
  input: AgentWorkflowRunInput,
  newest: JsonObject = {},
): AgentWorkflowRunInput {
  if (Object.keys(newest).length === 0) return input;
  const before =
    input.metadata === undefined ? undefined : ownField(input.metadata, "workflowResumes");
  return {
    ...input,
    metadata: {
      ...input.metadata,
      workflowResumes: { ...(isObject(before) ? before : {}), ...newest },
    },
  };
}

/** `checkpoint` as the start of an attempt that sends nothing and goes on from the state of the thread (the bridge's events.ts). */
export function fromThreadState(checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint {
  const bridge = ownField(checkpoint.state, "bridge");
  return {
    ...checkpoint,
    state: {
      ...checkpoint.state,
      bridge: { ...(isObject(bridge) ? bridge : {}), studioGoesOn: true },
    },
  };
}
