// A LangGraph run that waits goes on from where its thread stands, not from where the run stopped. Once another run of the
// thread has started, "continue" or an answer for the older one would let the other run's next step go, or answer its
// question, although nobody decided that.
import { StudioProtocolError } from "@omega/studio-protocol";
import { ownField } from "../own-fields.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { newestStep } from "./cut-off-answer.js";
import type { StudioRunIndexEntry } from "./run-index.js";

/** A run linked before this one can start after it when it waited for its turn or for a time: how many of those are looked at. */
const EARLIER = 100;

/** The run of the thread that started after `runId`; undefined when there is none. One that never started has touched nothing. */
async function runAfter(
  store: StudioDevStore,
  runId: string,
  threadId: string,
): Promise<StudioRunIndexEntry | undefined> {
  const { index } = store.runStore;
  const own = await index.get(runId);
  if (own?.workflow.metadata?.bridgeFramework !== "langgraph") return undefined;
  const ids = await store.records.threads.runsOf(threadId);
  const at = ids.indexOf(runId);
  const startedAfter = async (id: string, linkedLater: boolean) => {
    const run = await index.get(id);
    if (run === undefined || run.attempt === 0) return undefined;
    // An edit of the thread's state is kept as a run, but no step of it waits or runs: the thread itself shows what it changed.
    if (run.input.metadata?.studioBridgeStateEdit !== undefined) return undefined;
    const isLater =
      run.startedAt > own.startedAt || (linkedLater && run.startedAt === own.startedAt);
    return isLater ? run : undefined;
  };
  for (const id of ids.slice(at + 1).reverse()) {
    const run = await startedAfter(id, true);
    if (run !== undefined) return run;
  }
  for (const id of ids.slice(Math.max(0, at - EARLIER), Math.max(0, at)).reverse()) {
    const run = await startedAfter(id, false);
    if (run !== undefined) return run;
  }
  return undefined;
}

/** Refuses to carry on `runId` when another run of its thread started after it (409, `details.refusal` `newer_run_on_thread`). */
export async function refuseOlderRun(
  store: StudioDevStore,
  runId: string,
  threadId: string,
): Promise<void> {
  const newer = await runAfter(store, runId, threadId);
  if (newer === undefined) return;
  throw new StudioProtocolError(
    "invalid_run",
    `Run ${runId} is no longer the newest run of its thread: run ${newer.id} started after it, and the graph would go on from where that run is. ` +
      `Nothing ran. ${newer.status === "waiting" ? `Decide on run ${newer.id}, or start a new run.` : "Start a new run."}`,
    409,
    { refusal: "newer_run_on_thread", runId, newerRunId: newer.id },
  );
}

/**
 * Refuses to continue `run`, which was cut off, when the thread's own state was edited after its last recorded step (409,
 * `details.refusal` `state_edited_after_stop`): Continue goes on from that step, and the edit would be lost without a word.
 */
export async function refuseLostEdit(
  store: StudioDevStore,
  run: StudioRunIndexEntry,
  threadId: string,
): Promise<void> {
  const isEdit = (entry: StudioRunIndexEntry) =>
    entry.input.metadata?.studioBridgeStateEdit !== undefined;
  const step = newestStep(run);
  if (run.workflow.metadata?.bridgeFramework !== "langgraph" || isEdit(run)) return;
  // A run that waits or is paused goes on from where its thread is, and the edit counts there.
  if (step === undefined || step.phase === "waiting") return;
  if (run.status !== "interrupted" && run.status !== "running") return;
  const ids = await store.records.threads.runsOf(threadId);
  for (const id of ids.slice(ids.indexOf(run.id) + 1).reverse()) {
    const edit = await store.runStore.index.get(id);
    if (edit === undefined || !isEdit(edit) || edit.startedAt < step.createdAt) continue;
    const bridge = edit.checkpoints.at(-1)?.state.bridge;
    if (bridge !== null && typeof bridge === "object" && !Array.isArray(bridge)) {
      const outcome = ownField(bridge, "stateEditOutcome"),
        sdk = ownField(bridge, "sdkCheckpoint");
      if (outcome === "refused") continue;
      // The state of a subgraph is its own: the thread's stays where it was.
      const inside = sdk !== null && typeof sdk === "object" && ownField(sdk, "checkpointNs");
      if (outcome === "committed" && typeof inside === "string" && inside !== "") continue;
    }
    // A run that has gone on from the edit since is the better reason, and names that run.
    await refuseOlderRun(store, run.id, threadId);
    throw new StudioProtocolError(
      "invalid_run",
      "The state of this thread was edited after the run stopped. Continue would lose the edit. Nothing ran. " +
        "Start a run without input (`input: null`) on the thread to go on from the edited state.",
      409,
      { refusal: "state_edited_after_stop", runId: run.id, editRunId: edit.id },
    );
  }
}
