// The earlier turns a native agent's run is given when it is sent as a message on a thread: one concern.
// `{ "messages": [{ "role": "user", "content": "..." }] }` is what LangGraph clients send, and there the thread
// remembers. The turns are the `messages` the thread's state shows before this run (threads/thread-messages.ts), so an
// edited message, a fork and an earlier checkpoint count for the model as they do for whoever reads the state. The server
// reads them as each attempt starts, after the multitask strategy and the queue, and hands them to the attempt
// (run-execution.ts). A run this server may not show (another server's, without a shared mask key) never stops the new one:
// the turns start after it, and the server's log says so. They are never stored with the run and never taken from the request: the run keeps the input it was
// sent, a rolled back or deleted run is not in them, and Continue reads the same turns again. Any other input is one message
// with no history, as before.

import type { AgentWorkflowRunInput } from "@omega/core";
import {
  isJsonObject,
  studioSubagentModelOf,
  type JsonValue,
  type StudioChatHistoryMessage,
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { chatAfter, priorChat, type ChatHistoryRead } from "../threads/thread-messages.js";
import { plainUserMessageOf, textOfContent } from "./chat-app.js";

/** How many of the thread's latest runs are read: a long thread costs no more per turn than one this long. */
export const THREAD_HISTORY_RUNS = 20;

/** Which run asks for its thread's turns. */
export interface ThreadHistoryTarget {
  /** The run's id, once it has one: a queued run, a resume or a Continue. */
  readonly runId?: string;
  /** The thread of a run that has no id yet. */
  readonly threadId?: string | null;
  /** The run a new one repeats (Run again, a fork or a replay): it is given the turns that run was given. */
  readonly repeats?: string;
  /** The server put the thread state the run starts from in its metadata; without this a caller may have written it. */
  readonly seeded?: boolean;
  /** A schedule started it. */
  readonly scheduled?: boolean;
}

/** The turns before this run, oldest first; undefined when it gets none. */
export async function readThreadHistory(
  state: StudioServerState,
  target: ThreadHistoryTarget,
  input: Pick<AgentWorkflowRunInput, "input" | "metadata">,
  leftOut?: (threadId: string, runId: string, reason: string) => void,
): Promise<readonly StudioChatHistoryMessage[] | undefined> {
  if (
    plainUserMessageOf(input.input) === undefined ||
    studioSubagentModelOf(input.metadata) !== undefined
  )
    return undefined;
  const { devStore } = state;
  const { threads } = devStore.records;
  const known = target.runId ?? target.repeats;
  const link = known === undefined ? undefined : await threads.linkOf(known);
  const threadId = link?.threadId ?? target.threadId;
  if (threadId == null) return undefined;
  const entryId = link?.entryId ?? (await threads.get(threadId))?.entryId;
  if (entryId == null || state.entries.get(entryId)?.kind !== "agent") return undefined;
  // A schedule's firings are separate reports, not a conversation.
  if (
    target.scheduled === true ||
    (target.runId !== undefined &&
      (await policyOf(state, target.runId))?.startedBy?.kind === "schedule")
  )
    return undefined;

  // Runs are read oldest first, so the last refusal is where the turns start.
  let refusal: { readonly runId: string; readonly reason: string } | undefined;
  const history: ChatHistoryRead = {
    limit: THREAD_HISTORY_RUNS,
    refused: (runId, reason) => {
      refusal = { runId, reason };
    },
  };
  const turns = turnsOf(await earlierMessages(state, threadId, known, history, target, input));
  if (refusal !== undefined) leftOut?.(threadId, refusal.runId, refusal.reason);
  return turns;
}

/** The messages of the thread's state before the run. */
async function earlierMessages(
  state: StudioServerState,
  threadId: string,
  known: string | undefined,
  history: ChatHistoryRead,
  target: ThreadHistoryTarget,
  input: Pick<AgentWorkflowRunInput, "metadata">,
): Promise<readonly JsonValue[]> {
  // The run itself is one of the runs read back.
  if (known !== undefined) {
    const read = { ...history, limit: THREAD_HISTORY_RUNS + 1 };
    return (await priorChat(state, threadId, known, read)).messages;
  }
  const seed = target.seeded === true ? input.metadata?.threadState : undefined;
  if (
    isJsonObject(seed) &&
    typeof seed.runId === "string" &&
    typeof seed.checkpointId === "string"
  ) {
    return await chatAfter(state, threadId, seed.runId, history, seed.checkpointId);
  }
  const last = (await state.devStore.records.threads.runsOf(threadId)).at(-1);
  return last === undefined ? [] : await chatAfter(state, threadId, last, history);
}

/** The state's messages as the model's turns: the agent's answers are its own, whatever else a caller sent is the user's. */
function turnsOf(messages: readonly JsonValue[]): readonly StudioChatHistoryMessage[] | undefined {
  const turns = messages.filter(isJsonObject).map(
    (message): StudioChatHistoryMessage => ({
      role: message.type === "ai" ? "assistant" : "user",
      content: turnText(message.content),
    }),
  );
  return turns.length === 0 ? undefined : turns;
}

/** An earlier message as text. A picture or a file is named, not sent again: its bytes would be paid for with every turn. */
function turnText(content: JsonValue | undefined): string {
  const text = textOfContent(content);
  if (text !== undefined) return text;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((part) => {
      const kind = isJsonObject(part) && typeof part.type === "string" ? part.type : "part";
      return isJsonObject(part) && typeof part.text === "string" ? part.text : `[${kind}]`;
    })
    .join("\n");
}

/** A run's policy row: with a run store URL from the run store, where the run may be another server's. */
const policyOf = async ({ devStore }: StudioServerState, runId: string) =>
  devStore.runStoreExternal
    ? await devStore.records.policies?.get(runId)
    : devStore.policies.get(runId);
