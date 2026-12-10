// Native LangGraph ThreadState beside Omega's own checkpoint, for Python LangGraph bridge threads (GET thread state and
// history). A Studio checkpoint gets `native` only through its exact mapped SDK id (same entry, same thread, root
// namespace: bridgeReplayCheckpointId), never by inferring the bridge's native head. Every bridge refusal or failure
// (busy, too large, unsupported, invalid rows, transport) leaves the response as it was: no `native`, no new status.
import { BRIDGE_ENTRY_KIND, bridgeReplayCheckpointId, type BridgeNativeThreadState, type BridgeThreadHistoryApp } from "@omega/studio-adapter-bridge";
import type { StudioCheckpoint, StudioCheckpointState, StudioLangGraphThreadState, StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";

/** The most native rows one history page reads (the bridge's own bound). */
const NATIVE_PAGE_LIMIT = 100;

interface NativeThread { readonly id: string; readonly entryId: string | null }

function statesApp(state: StudioServerState, entryId: string | null): BridgeThreadHistoryApp["readBridgeThreadStates"] {
  if (entryId === null || state.entries.get(entryId)?.kind !== BRIDGE_ENTRY_KIND) return undefined;
  const app = state.executions.get(entryId)?.fixture.app as BridgeThreadHistoryApp | undefined;
  return app?.readBridgeThreadStates?.bind(app);
}

function sdkIdOf(checkpoint: StudioCheckpoint, thread: NativeThread): string | undefined {
  return thread.entryId === null ? undefined : bridgeReplayCheckpointId(checkpoint, thread.entryId, thread.id);
}

type NativeRead = { readonly status: "ok"; readonly states: readonly BridgeNativeThreadState[] } | { readonly status: "none" } | { readonly status: "busy" } | { readonly status: "failed" };

/** One native read: "none" when the bridge cannot give native state (unsupported, too large, invalid rows), "failed" for a transport error. */
async function readNative(state: StudioServerState, thread: NativeThread, limit: number, from: { readonly checkpointId: string } | { readonly before: string }): Promise<NativeRead> {
  const read = statesApp(state, thread.entryId);
  if (read === undefined) return { status: "none" };
  try {
    const result = await read(thread.id, limit, from);
    if (result.status === "ok") return result;
    return result.status === "busy" ? { status: "busy" } : result.status === "failed" ? { status: "failed" } : { status: "none" };
  } catch { return { status: "failed" }; }
}

async function readStates(state: StudioServerState, thread: NativeThread, limit: number, from: { readonly checkpointId: string } | { readonly before: string }): Promise<readonly BridgeNativeThreadState[] | undefined> {
  const result = await readNative(state, thread, limit, from);
  return result.status === "ok" ? result.states : undefined;
}

/**
 * The selected checkpoint's native ThreadState: its own SDK id, else the newest mapped checkpoint of the same run at or
 * before it (a run's final wrapper stands for its run's last mapped native checkpoint).
 */
export async function nativeThreadState(state: StudioServerState, thread: NativeThread, view: StudioRunView | undefined,
  checkpoint: StudioCheckpoint | undefined): Promise<StudioLangGraphThreadState | undefined> {
  if (view === undefined || checkpoint === undefined || statesApp(state, thread.entryId) === undefined) return undefined;
  const index = view.checkpoints.findIndex(item => item.id === checkpoint.id);
  let sdk: string | undefined;
  for (let at = index; at >= 0 && sdk === undefined; at -= 1) sdk = sdkIdOf(view.checkpoints[at]!, thread);
  if (sdk === undefined) return undefined;
  const rows = await readStates(state, thread, 1, { checkpointId: sdk });
  const row = rows?.find(item => item.checkpoint.checkpoint_id === sdk);
  return row as StudioLangGraphThreadState | undefined;
}

/**
 * The native head of a bridge thread that has NO run: the state a seed wrote (POST /studio/v1/threads/{id}/seed, bridge-thread-state.ts
 * seedBridgeThread), which no Omega checkpoint maps. Only a thread with no run on a bridge entry that reads native history; any refusal,
 * busy bridge or empty native history answers undefined, as every other native read does.
 */
export async function seededNativeThreadState(state: StudioServerState, thread: NativeThread): Promise<StudioLangGraphThreadState | undefined> {
  if (statesApp(state, thread.entryId) === undefined || state.devStore.threads.runsOf(thread.id).length > 0) return undefined;
  const app = state.executions.get(thread.entryId!)?.fixture.app as BridgeThreadHistoryApp | undefined;
  try {
    const history = await app?.readBridgeHistory?.(thread.id, 1);
    const head = history?.status === "ok" ? history.checkpoints[0]?.checkpoint_id : undefined;
    if (head === undefined) return undefined;
    const rows = await readStates(state, thread, 1, { checkpointId: head });
    return rows?.find(item => item.checkpoint.checkpoint_id === head) as StudioLangGraphThreadState | undefined;
  } catch { return undefined; }
}

/**
 * The most native reads one history read makes (each reads NATIVE_PAGE_LIMIT rows): a bound, not a target. It is the
 * bound of a metadata or checkpoint filter on a bridge thread too: the newest NATIVE_HISTORY_MAX_ROWS native root checkpoints.
 */
const NATIVE_PAGE_READS = 20;
export const NATIVE_HISTORY_MAX_ROWS = NATIVE_PAGE_READS * NATIVE_PAGE_LIMIT;

export interface NativeHistory {
  /** The items, `native` on each one mapped to a root SDK checkpoint the reads reached. */
  readonly items: StudioCheckpointState[];
  /** A mapped item no read reached because NATIVE_HISTORY_MAX_ROWS rows were read without covering it. */
  readonly bounded: boolean;
  /** A read the bridge refused as busy, or that failed in transport (what was read before it is kept). */
  readonly refused: "busy" | "failed" | undefined;
}

/**
 * Items with `native` on each one mapped to a root SDK checkpoint. The first read starts at the newest mapped id; while a
 * mapped id is still uncovered and the last read was full, the next read continues `before` the oldest row read, up to
 * NATIVE_PAGE_READS reads. A failed later read keeps what was read already.
 */
export async function readNativeHistory(state: StudioServerState, thread: NativeThread, items: readonly StudioCheckpointState[]): Promise<NativeHistory> {
  // A namespace item's state is the subgraph's own values, which a graph shapes freely: only a root checkpoint's wrapper
  // (the recorded `bridge` marker beside `values`) names a native id.
  const mapped = items.map(item => item.checkpointNs === undefined ? sdkIdOf(item.checkpoint, thread) : undefined);
  const newest = mapped.find(id => id !== undefined);
  if (newest === undefined) return { items: [...items], bounded: false, refused: undefined };
  const wanted = new Set(mapped.filter((id): id is string => id !== undefined));
  const byId = new Map<string, BridgeNativeThreadState>();
  let from: { readonly checkpointId: string } | { readonly before: string } = { checkpointId: newest };
  let bounded = false;
  let refused: "busy" | "failed" | undefined;
  for (let reads = 0; reads < NATIVE_PAGE_READS; reads += 1) {
    const result = await readNative(state, thread, NATIVE_PAGE_LIMIT, from);
    if (result.status === "busy" || result.status === "failed") { refused = result.status; break; }
    if (result.status === "none" || result.states.length === 0) break;
    for (const row of result.states) byId.set(row.checkpoint.checkpoint_id, row);
    if ([...wanted].every(id => byId.has(id)) || result.states.length < NATIVE_PAGE_LIMIT) break;
    if (reads === NATIVE_PAGE_READS - 1) bounded = true;
    from = { before: result.states[result.states.length - 1]!.checkpoint.checkpoint_id };
  }
  const out = items.map((item, index) => {
    const row = mapped[index] === undefined ? undefined : byId.get(mapped[index]!);
    return row === undefined ? item : { ...item, native: row as StudioLangGraphThreadState };
  });
  return { items: out, bounded, refused };
}

/** A history page with `native` on each item mapped to a root SDK checkpoint; every bridge refusal leaves the page as it was. */
export async function withNativeHistory(state: StudioServerState, thread: NativeThread, items: readonly StudioCheckpointState[]): Promise<StudioCheckpointState[]> {
  return (await readNativeHistory(state, thread, items)).items;
}
