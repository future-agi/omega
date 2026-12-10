// @omega/sdk/react: `useStream`, a deployed Omega agent's runs streamed into a React component. It wraps the
// framework-free run stream store (`createRunStreamStore`, also on the package root) with `useSyncExternalStore`, so
// the component renders again on each change. React is an optional peer dependency: only this entry point imports it.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { createRunStreamStore, type LangGraphRunStreamStore, type LangGraphRunStreamStoreOptions, type RunStreamSnapshot } from "../remote/stream-store.js";
import { RemoteAgentError } from "../remote/errors.js";
import type { RemoteAgentClient, RemoteClientLike } from "../remote/types.js";

export type { RemoteClientLike } from "../remote/types.js";
export type { LangGraphRunStreamStore, LangGraphRunStreamStoreOptions, RunStreamStorage, RunStreamCommandOptions, RunStreamMessage, RunStreamSnapshot, RunStreamStoreOptions, RunStreamSubmitOptions } from "../remote/stream-store.js";

const EVENT_CALLBACKS = ["onUpdateEvent", "onCustomEvent", "onCheckpointEvent", "onTaskEvent", "onDebugEvent"] as const;

/**
 * The client for the deployed agent (or `apiUrl` and `apiKey`), with the entry or assistant, thread and stream modes its runs use.
 * The store is built on the first render: a later `client`, `assistant`, `assistantId`, `apiUrl` or `streamMode` is not applied.
 * Remount the component (give it a new `key`) to use another one. A changed `threadId` is followed, and the callbacks
 * (`onError`, `onFinish`, `onThreadId` and the others) are the latest render's.
 */
export interface UseStreamOptions<C extends RemoteClientLike = RemoteAgentClient> extends LangGraphRunStreamStoreOptions {
  /** The client from `connect(url, { token })`. Without it, `apiUrl` (and `apiKey`) build one. */
  readonly client?: C;
}

/** The store's snapshot, with its `submit`, `stop`, `join` and `resume`, and LangGraph's names for what the hook offers. */
export type UseStreamResult<C extends RemoteClientLike = RemoteAgentClient> = RunStreamSnapshot & Pick<LangGraphRunStreamStore, "submit" | "stop" | "join" | "joinStream" | "resume" | "switchThread"> & {
  /** The client the hook streams through. */
  readonly client: C;
  /** The assistant the options name. */
  readonly assistantId: string | undefined;
  /** Always `""`: branching is not supported. Fork from a checkpoint with `client.runs.fork`. */
  readonly branch: string;
  /** Refused: branching is not supported. Fork from a checkpoint with `client.runs.fork`. */
  readonly setBranch: (branch: string) => never;
  /** Always undefined: messages carry no branch metadata. */
  readonly getMessagesMetadata: (message: unknown, index?: number) => undefined;
};

/** Streams a deployed agent's runs into a component: messages, values, loading, error, and submit, stop, join and resume. */
export function useStream<C extends RemoteClientLike = RemoteAgentClient>(options: UseStreamOptions<C>): UseStreamResult<C> {
  // One ref holds the store with what the effects compare: the thread the hook last followed, and whether it mounted.
  const ref = useRef<{ store: ReturnType<typeof createRunStreamStore<RemoteClientLike>>; seen: string | null; mounted: boolean; options: UseStreamOptions<C> } | null>(null);
  const first = ref.current === null;
  // The store reads its callbacks through the latest render's options, so an inline callback that closes over new state
  // is the one called. The store reports the thread it creates on a first submit; that thread is the one the app is about
  // to hand back as `threadId`, so it counts as followed and the effect below does not switch to it (a switch closes the live stream).
  const latest = { get current(): UseStreamOptions<C> { return ref.current?.options ?? options; } };
  ref.current ??= {
    store: createRunStreamStore(options.client, {
      ...options,
      onThreadId: (id: string) => { if (ref.current !== null) ref.current.seen = id; latest.current.onThreadId?.(id); },
      onError: (error: unknown) => { latest.current.onError?.(error); },
      onFinish: (state, run) => { latest.current.onFinish?.(state, run); },
      onCreated: (run) => { latest.current.onCreated?.(run); },
      onStop: () => { latest.current.onStop?.(); },
      // A mode callback adds its mode to the stream, so only one given on the first render is read.
      ...Object.fromEntries(EVENT_CALLBACKS.filter((name) => options[name] !== undefined).map((name) => [name, (...args: unknown[]) => (latest.current[name] as ((...a: unknown[]) => void) | undefined)?.(...args)]))
    }),
    seen: options.threadId ?? null, mounted: false, options
  };
  ref.current.options = options;
  const hooked = ref.current;
  const store = hooked.store;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const wanted = options.threadId ?? null;
  // The hook follows its threadId option: a new one clears the stream and reads that thread's state.
  // On mount: read the thread's state (LangGraph view or fetchStateHistory) and join the run kept for a reload.
  useEffect(() => {
    hooked.mounted = true;
    if (first && wanted !== null && (options.frameView === "langgraph" || options.fetchStateHistory !== undefined)) void store.loadThread();
    if (options.reconnectOnMount !== undefined && options.reconnectOnMount !== false) void store.reconnect();
    // Unmounting closes the stream and leaves the run going, so the next mount can join it again.
    return () => { store.close(); };
  }, [store]);
  useEffect(() => {
    if (hooked.mounted && hooked.seen !== wanted) { hooked.seen = wanted; void store.switchThread(wanted); }
  }, [wanted, store]);
  return {
    ...snapshot, submit: store.submit, stop: store.stop, join: store.join, joinStream: store.joinStream, resume: store.resume,
    switchThread: store.switchThread, client: store.client as C, assistantId: typeof options.assistant === "string" ? options.assistant : options.assistantId,
    branch: "", setBranch: () => { throw refusedBranching(); }, getMessagesMetadata: () => undefined
  };
}

function refusedBranching(): Error {
  return new RemoteAgentError(null, "invalid_request", "useStream does not support branching. Fork from a checkpoint with client.runs.fork(runId, { checkpointId }).");
}
