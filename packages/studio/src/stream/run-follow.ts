// Following one run's events from a position: one concern. The stored part comes from the durable per-run
// event log (the seqs a client saw before a drop or a restart), then, while the run executes in this server,
// its live events (replayed from its in-memory copy and listened to in one synchronous step, so none falls
// between), then its end. A run a peer process executes is polled from the log; a run that predates the log
// is read from its record. Every event carries its stored seq, so `afterSeq` resumes with no gap or repeat. A
// queued run is waited for (polled) until it starts.

import { parseStudioEvent, runFromRecord, type StudioChatOutputTruncation, type StudioRunStatus } from "@omega/studio-protocol";
import type { AgentWorkflowStreamEvent, JsonObject, WorkflowRunRecord } from "@omega/core";
import { runRow } from "../runs/run-row.js";
import { createLaneRedaction } from "./modes/lane-redaction.js";
import { recoverInterruptedRun } from "../runs/interrupted-recovery.js";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "../threads/run-views.js";
import { publicStreamEvent } from "../checkpoint-public-state.js";
import { sqliteRunCore } from "../runs/sqlite-run-store.js";
import { REVIEWER_NOTE_WITHHELD, StudioReviewerNotesRead, type StudioReviewerNotes } from "../content-lane/reviewer-notes.js";

const PEER_POLL_MS = 250;

export interface StudioRunSink {
  event(seq: number, event: JsonObject): void;
  /** Optional state warmup for frames after a cursor; the prefix itself must not be emitted. */
  prime?(event: JsonObject): void;
  /** Once the stored part has been sent, before live events or the end. */
  replayed(lastSeq: number | null): void;
  /** An active or queued attempt is being followed. */
  live?(): void;
  /** The run stopped executing with this status; `outputTruncation` is the marker its answer carries, when it was cut. */
  end(status: StudioRunStatus, outputTruncation?: StudioChatOutputTruncation): void;
  /** The run's attempt failed to finalize; its message. */
  error(message: string): void;
}

export interface StudioRunFollower {
  /** Resolves once the stored part is written and live events (if any) are being listened to, or the run ended. */
  readonly ready: Promise<void>;
  stop(): void;
}

/** True when some store knows the run (checked before a stream answers 200). */
export async function studioRunExists(state: StudioServerState, runId: string): Promise<boolean> {
  if (state.reads.registry.active.has(runId) || (await runRow(state.devStore.runStore.index, runId)) !== undefined || (await state.devStore.runStore.events.count(runId)) > 0) return true;
  return (await storedRecord(state, runId)) !== undefined;
}

interface ThreadFollowerNotes {
  readonly read: StudioReviewerNotesRead;
  readonly threadId: string;
  readonly refresh?: boolean;
}

export function followStudioRun(state: StudioServerState, runId: string, afterSeq: number, sink: StudioRunSink, threadNotes?: ThreadFollowerNotes): StudioRunFollower {
  let last = afterSeq;
  const formCount = () => state.secrets?.forms().length ?? 0;
  // Rebuild the skipped prefix only when masking or a mode's frame state needs it.
  let laneForms = formCount();
  let redactedThrough = laneForms === 0 && sink.prime === undefined ? afterSeq : 0;
  let stopped = false;
  let reviewerNotes: StudioReviewerNotes | undefined;
  let redactReviewLane: ReturnType<typeof createLaneRedaction> | undefined;
  let unlisten: () => void = () => undefined;
  let replayedSent = false;
  // Each served follower masks its own copy; raw events remain available for execution and resume.
  let redactLane = createLaneRedaction(state.secrets);
  // On a run store URL the log is read through the async store, so a caller that is about to send log events reads the whole
  // log first (only when a value was announced since the lane was built): the lane rebuild then reads that copy.
  let history: readonly { readonly seq: number; readonly event: JsonObject }[] | undefined;
  const readHistory = async (): Promise<void> => {
    history = state.devStore.runStoreExternal && formCount() > laneForms ? await state.devStore.runStore.events.list(runId, 0) : undefined;
  };
  // The run's events up to a seq, from the copy this follower reads (in-memory while executing here, else the log).
  const eventsThrough = (through: number): readonly JsonObject[] => {
    const active = state.reads.registry.active.get(runId);
    if (active !== undefined) return active.events.slice(0, through) as unknown as readonly JsonObject[];
    if (history !== undefined) return history.filter((item) => item.seq <= through).map((item) => item.event);
    // sync: called from send, which the active run's synchronous listener calls for each live event (the local file).
    return sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).events.list(runId, 0).filter((item) => item.seq <= through).map((item) => item.event);
  };
  let liveSent = false;
  const replayed = (live: boolean) => {
    if (stopped) return;
    if (live && !liveSent) { liveSent = true; sink.live?.(); }
    if (replayedSent || stopped) return;
    replayedSent = true;
    sink.replayed(last > 0 ? last : null);
  };
  const send = (seq: number, event: JsonObject) => {
    if (stopped) return;
    const forms = formCount();
    if (forms > laneForms) {
      // A value announced after this follower started (or the lane last grew): rebuild the lane from the run's
      // first event, in order and unsent, so a value whose start this lane already passed is still masked.
      laneForms = forms;
      redactLane = createLaneRedaction(state.secrets);
      redactReviewLane = reviewLane();
      for (const prior of eventsThrough(seq - 1)) {
        const visible = redactLane(prior as unknown as AgentWorkflowStreamEvent);
        redactReviewLane?.(visible);
      }
      redactedThrough = Math.max(redactedThrough, seq - 1);
    }
    if (seq <= redactedThrough) return;
    // A reconnect can begin halfway through a value. Warm this follower's lane with the skipped prefix too,
    // without sending those events again; otherwise the first suffix after Last-Event-ID would escape raw.
    const laned = redactLane(event as unknown as AgentWorkflowStreamEvent);
    const served = (redactReviewLane?.(laned) ?? laned) as unknown as JsonObject;
    redactedThrough = seq;
    if (seq <= last) { sink.prime?.(served); return; }
    last = seq;
    sink.event(seq, publicStreamEvent(reviewerNotes?.redact(served) ?? served));
  };
  const finish = (fn: () => void) => { if (!stopped) { stopped = true; unlisten(); fn(); } };
  const message = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    return reviewerNotes?.redact(text) ?? text;
  };
  const reviewLane = () => {
    const notes = reviewerNotes;
    return notes === undefined ? undefined : createLaneRedaction({ forms: () => notes.forms(), redact: notes.redact },
      { placeholder: REVIEWER_NOTE_WITHHELD, redactValue: (value) => notes.redactContent(value) });
  };
  // A run store URL: a run this server does not execute is shown only when its masks are this server's (runs/run-masks.ts), and
  // each batch read from the log is sent only after a mask reload that started after the read. False: the follower has ended.
  let checked = false;
  const masked = async (): Promise<boolean> => {
    const masks = state.masks;
    if (masks === undefined) return true;
    try {
      if (!checked) { await masks.checkRun(runId, false); checked = true; }
      await masks.fresh();
      return !stopped;
    } catch (error) { finish(() => sink.error(message(error))); return false; }
  };
  const ready = (async () => {
    if (state.calls?.contentLane === "off") {
      if (threadNotes?.refresh === true) await threadNotes.read.refreshRun(threadNotes.threadId, runId);
      const notes = threadNotes?.read ?? new StudioReviewerNotesRead(state);
      reviewerNotes = await notes.read(threadNotes === undefined ? { runId } : { runId, threadId: threadNotes.threadId });
      redactReviewLane = reviewLane();
      // Old local-lane records can split a note across model deltas, including at the replay cursor.
      if (reviewerNotes?.forms().length) redactedThrough = 0;
    }
    for (;;) {
      if (stopped) return;
      const active = state.reads.registry.active.get(runId);
      if (active !== undefined) {
        // Replay and listen in one synchronous step: the in-memory events are the log, seq for seq.
        active.events.forEach((event, index) => send(index + 1, event));
        replayed(true);
        if (stopped) return;
        const unsubscribe = active.listen({
          event: (event, seq) => send(seq, event),
          finish: (error) => {
            if (error !== undefined) { finish(() => sink.error(message(error))); return; }
            // The attempt clears itself from the registry right after its listeners hear the end.
            setImmediate(() => { unlisten = () => undefined; void ended(); });
          }
        });
        // The sink can stop the follower while replay is still delivering events.
        if (stopped) unsubscribe(); else unlisten = unsubscribe;
        return;
      }
      const entry = await runRow(state.devStore.runStore.index, runId);
      if (entry === undefined && (await state.devStore.runStore.events.count(runId)) === 0) {
        const record = await storedRecord(state, runId);
        if (state.reads.registry.active.has(runId)) continue;
        if (!await masked()) return;
        const recorded = (record?.streamEvents ?? []).map((event, index) => ({ seq: index + 1, event: parseStudioEvent(event) }));
        // On a run store URL a run whose only copy is its stored record: the lane rebuild reads that record.
        if (state.devStore.runStoreExternal) history = recorded;
        recorded.forEach((item) => send(item.seq, item.event));
        replayed(false);
        const stored = record === undefined ? undefined : runFromRecord(record);
        finish(() => {
          const status = stored === undefined ? "failed" : stored.status;
          if (stored?.outputTruncation === undefined) sink.end(status); else sink.end(status, stored.outputTruncation);
        });
        return;
      }
      const batch = await state.devStore.runStore.events.list(runId, redactedThrough);
      if (!await masked()) return;
      await readHistory();
      for (const item of batch) send(item.seq, item.event);
      if ((entry?.status === "running" && !(await recoverInterruptedRun(state.devStore.runStore.index, entry))) || entry?.status === "queued") {
        replayed(true);
        await sleep(PEER_POLL_MS);
        continue;
      }
      await ended();
      return;
    }
  })();
  // The run is not executing here: send what the log gained meanwhile, then its status. A Continue that
  // started in between is followed instead.
  async function ended(): Promise<void> {
    let status: StudioRunStatus;
    let outputTruncation: StudioChatOutputTruncation | undefined;
    try {
      // This path reads only the status and numeric truncation marker; the follower already owns its event mask.
      const view = await readRunView(state, runId, "seed");
      status = view.status;
      outputTruncation = reviewerNotes?.redact(view.outputTruncation) ?? view.outputTruncation;
    }
    catch (error) { replayed(false); finish(() => sink.error(message(error))); return; }
    if (stopped) return;
    if (state.reads.registry.active.has(runId) || status === "running" || status === "queued") {
      replayed(true);
      if ((status === "running" || status === "queued") && !state.reads.registry.active.has(runId)) await sleep(PEER_POLL_MS);
      void restart();
      return;
    }
    const batch = await state.devStore.runStore.events.list(runId, redactedThrough);
    if (!await masked()) return;
    await readHistory();
    for (const item of batch) send(item.seq, item.event);
    replayed(false);
    finish(() => { if (outputTruncation === undefined) sink.end(status); else sink.end(status, outputTruncation); });
  }
  function restart(): Promise<void> {
    if (stopped) return Promise.resolve();
    const next = followStudioRun(state, runId, last, { ...sink, replayed: () => undefined },
      threadNotes === undefined ? undefined : { ...threadNotes, refresh: true });
    // The child's synchronous replay can stop this follower before the child's handle is installed.
    if (stopped) next.stop(); else unlisten = () => next.stop();
    return next.ready;
  }
  return { ready, stop: () => { stopped = true; unlisten(); } };
}

async function storedRecord(state: StudioServerState, runId: string): Promise<WorkflowRunRecord | undefined> {
  return (await state.devStore.runs.get(runId)) ?? (await state.reads.legacy?.get(runId));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
}
