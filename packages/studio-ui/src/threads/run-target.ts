// Where a run from the page goes (UX spec §4.6, LG-057): one concern. On a conversation's screen it is added to that
// thread; on an agent's screen it starts a new conversation, named by its first message when the composer gives one
// (STUDIO-10X §4: conversations are titled by their first input), else "Conversation N"; sent without a conversation
// (the API's stateless run) it belongs to none and creates none. Every run starts in the background, so the page follows it live.

import { STUDIO_CHAT_MESSAGE_LIMIT, StudioClientError, type StudioBreakpoints, StudioClient, StudioPresetRef, type StudioReasoningEffort, StudioRunPolicy, StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { rememberCreatedThread } from "./created-threads.js";

export type RunTarget =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "new-thread"; readonly name?: string | undefined }
  | { readonly kind: "stateless" };

export interface StartedRun {
  readonly run: StudioRunView;
  /** The thread the run is on; undefined for a stateless run. */
  readonly threadId: string | undefined;
}

/** What a run from the page is sent with besides its input. */
export interface RunStartOptions {
  /** The run options the page sets (⋯ > Run options); none by default. */
  readonly policy?: StudioRunPolicy | undefined;
  /** The run preset chosen in the run bar (W12): a preset, null for the entry as written, absent for its default. */
  readonly preset?: StudioPresetRef | null | undefined;
  /** The pause points set on the graph (sent with the run). */
  readonly breakpoints?: StudioBreakpoints | undefined;
  /** Start a new pass seeded with the conversation's saved state (a conversation's run only). */
  readonly fromThreadState?: boolean | undefined;
  /** The model chosen in the run bar, one the entry registered; absent runs the agent's own. */
  readonly model?: string | undefined;
  /** The reasoning effort chosen in Run settings; absent sends none (the agent's or the provider's applies). */
  readonly reasoningEffort?: StudioReasoningEffort | undefined;
  /** The tracing project (name) the run is recorded into (Run settings > Project); absent records it in none. */
  readonly project?: string | undefined;
  /**
   * The entry is a chat agent (an Agent entry's Graph): a message (a text input) goes as the conversation's next chat
   * message, so the server gives the agent the conversation's earlier messages (studio chat/send.ts turnInput). The run
   * start's fromThreadState is refused for an agent session (studio threads/run-start.ts), so any other input starts fresh.
   */
  readonly chat?: boolean | undefined;
  /**
   * The reply a chat message follows on a conversation: the newest chat reply of the branch shown (story/send-after.ts),
   * null for the top; absent follows the conversation's newest reply. A new conversation's message is at its top.
   */
  readonly after?: string | null | undefined;
}

/** Whether a run from the page goes as the conversation's next chat message (see RunStartOptions.chat). */
export function sendsAsChatMessage(input: unknown, target: RunTarget, options: RunStartOptions): input is string {
  const policy = options.policy ?? {};
  return options.chat === true && typeof input === "string" && input.trim() !== "" && target.kind !== "stateless"
    && options.breakpoints === undefined && options.fromThreadState !== true && Object.keys(policy).length === 0;
}

/**
 * Whether a chat agent's run on a conversation starts fresh (a run, not its next chat message), so it does not see the
 * earlier messages: the same rule startEntryRun sends by. False for any other entry and for a run without a conversation.
 */
export function startsFreshRun(input: unknown, target: RunTarget, options: RunStartOptions): boolean {
  return options.chat === true && target.kind !== "stateless" && !sendsAsChatMessage(input, target, options);
}

export function entryRunBody(entryId: string, input: unknown, target: RunTarget, options: RunStartOptions) {
  return {
    ...(target.kind === "stateless" ? { entry: entryId } : {}), input: input as never,
    ...(options.policy ?? {}),
    ...(options.preset === undefined ? {} : { preset: options.preset }),
    ...(options.breakpoints === undefined ? {} : { breakpoints: options.breakpoints }),
    ...(target.kind === "thread" && Object.hasOwn(options, "fromThreadState") && options.fromThreadState === true ? { fromThreadState: true } : {}),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(options.project === undefined || options.project === "" ? {} : { project: options.project })
  };
}

/** Plain words for the two refusals of a saved-state start, or undefined for any other failure. */
function seedRefusalWords(error: unknown): string | undefined {
  if (!(error instanceof StudioClientError) || error.status !== 409) return undefined;
  if (error.code === "thread_busy") return "This chat is still running a turn. Wait for it to finish, then send again.";
  if (error.code === "invalid_run" && error.details !== undefined && Object.hasOwn(error.details, "runId")) {
    return "The last turn saved no step results to start from. Turn off \"Start from this conversation's saved state\" in Run settings, or send a turn that finishes a step first.";
  }
  return undefined;
}

export async function startEntryRun(
  api: StudioClient, entryId: string, input: unknown, target: RunTarget, options: RunStartOptions = {}
): Promise<StartedRun> {
  const body = entryRunBody(entryId, input, target, options);
  if (target.kind === "stateless") {
    return { run: await api.run(body, { background: true }), threadId: undefined };
  }
  const chat = sendsAsChatMessage(input, target, options);
  // Told before a conversation is made for it, which the refusal would leave empty in the list.
  if (chat && typeof input === "string" && input.length > STUDIO_CHAT_MESSAGE_LIMIT) {
    throw new Error(`The message has ${input.length.toLocaleString("en-US")} characters; ${STUDIO_CHAT_MESSAGE_LIMIT.toLocaleString("en-US")} is the most. Shorten it to send it.`);
  }
  const threadId = target.kind === "thread" ? target.threadId
    : target.name !== undefined && target.name.trim() !== "" ? rememberCreatedThread(await api.createThread({ entryId, name: target.name })).id
      : (await createNamedThread(api, entryId)).id;
  // The conversation made for a first message that the server then refuses is taken away again: none is left empty in the list.
  const send = (start: () => Promise<StudioRunView>) => target.kind === "thread" ? start() : start().catch(async (error: unknown) => {
    if (error instanceof StudioClientError && error.status >= 400 && error.status < 500) await removeEmptyThread(api, threadId);
    throw error;
  });
  if (chat) {
    // After the reply shown, as Chat sends; with none given the server follows the newest reply and builds the turn's history from it.
    const after = target.kind === "thread" ? options.after : null;
    const message = {
      message: input, ...(after === undefined ? {} : { after }),
      ...(options.preset === undefined ? {} : { preset: options.preset }), ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
      ...(options.project === undefined || options.project === "" ? {} : { project: options.project })
    };
    return { run: await send(() => api.sendChatMessage(threadId, message, { background: true })), threadId };
  }
  try {
    return { run: await send(() => api.runOnThread(threadId, body, { background: true })), threadId };
  } catch (error) {
    const words = Object.hasOwn(body, "fromThreadState") ? seedRefusalWords(error) : undefined;
    throw words === undefined ? error : new Error(words);
  }
}

/** Deletes a conversation that no run was started on; one that cannot be read or deleted stays. */
async function removeEmptyThread(api: StudioClient, threadId: string): Promise<void> {
  try { if ((await api.getThread(threadId)).runCount === 0) await api.deleteThread(threadId); } catch { /* the refusal of the message is what is said */ }
}

/** A new conversation of the agent named "Conversation N", N one more than the conversations it has (§4 words). */
export async function createNamedThread(api: StudioClient, entryId: string): Promise<StudioThread> {
  const { total } = await api.listThreads({ entry: entryId, limit: "1" });
  return rememberCreatedThread(await api.createThread({ entryId, name: `Chat ${total + 1}` }));
}
