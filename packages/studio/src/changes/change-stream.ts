// `GET /studio/v1/changes/stream`: the project change stream (changes.ts in the protocol) as SSE, one concern. It
// sends the whole project as one `studio.snapshot` frame, then `studio.replayed`, then each change the hub saw after
// that snapshot as one `studio.changes` frame, in order. Frame ids are `<epoch>:<seq>`. `Last-Event-ID` is not needed:
// a reconnect gets a fresh snapshot, which replaces what the client held. Changes this close together go out as one
// write (one HTTP chunk; see StudioSseWriter.events). It is an `api` route like the other streams, so the token, Host
// and Origin checks apply before it answers.

import { readInterruptView } from "../interrupts/read-view.js";
import { withReviewerNotesRead } from "../content-lane/reviewer-notes.js";
import type { JsonValue } from "@omega/core";
import { studioShownThread, type StudioChangeDelta, type StudioChangeFrame, type StudioStreamReplayed } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";
import { StudioSseWriter } from "../stream/sse-writer.js";
import { runInThreadScope } from "../threads/run-views.js";
import { studioThreadScope, threadScopeCovers } from "../threads/thread-stamp.js";
import { studioChangeHub, type StudioChangeSubscription } from "./change-hub.js";

/** Changes this close together go out as one write. */
const COALESCE_MS = 20;
const frameOf = (frame: StudioChangeFrame) => ({ id: `${frame.epoch}:${frame.seq}`, kind: frame.kind, data: frame as unknown as JsonValue });

export async function serveChangeStream(context: StudioRouteContext): Promise<void> {
  const { reply, state } = context;
  const scope = studioThreadScope(context);
  const framesOf = scopedChangeFrames(state, scope);
  let sent: number | undefined;
  const early: StudioChangeDelta[] = [];
  // The writer starts before the project is read, as on every stream: a client that leaves meanwhile ends it.
  const writer = new StudioSseWriter(reply.stream(), state.heartbeatMs, state.streams);
  if (!writer.start()) return;
  let sending = Promise.resolve();
  const send = (frames: readonly StudioChangeFrame[], replay?: StudioStreamReplayed) => {
    const write = (items: readonly StudioChangeFrame[]) => {
      if (replay === undefined) writer.events(items.map(frameOf));
      else writer.events([frameOf(items[0]!), { id: undefined, kind: replay.kind, data: { ...replay } }, ...items.slice(1).map(frameOf)], { opening: true });
    };
    if (state.calls.contentLane !== "off") { write(frames); return; }
    sending = sending.then(() => withReviewerNotesRead(state, async () => {
      if (writer.closed) return;
      write(await Promise.all(frames.map(async (frame) => ({
        ...frame, interrupts: await Promise.all(frame.interrupts.map((interrupt) => readInterruptView(state, interrupt)))
      }))));
    })).catch(() => { writer.end(); });
  };
  let batch: StudioChangeDelta[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Changes the hub publishes while the snapshot is read wait for it; those it already includes are dropped.
  let subscription: StudioChangeSubscription;
  try {
    subscription = await studioChangeHub(state).open((delta) => {
      if (sent === undefined) { early.push(delta); return; }
      if (delta.seq <= sent) return;
      if (batch.length === 0) timer = setTimeout(() => { const out = batch; batch = []; if (!writer.closed) send(out.flatMap(framesOf)); }, COALESCE_MS);
      batch.push(delta);
    });
  } catch (error) {
    // The headers are sent: the stream says why and ends (the client opens it again).
    writer.event(undefined, "studio.error", { kind: "studio.error", runId: null,
      error: scope === undefined ? (error instanceof Error ? error.message : String(error)) : "The scoped change stream is unavailable" });
    writer.end();
    return;
  }
  writer.onEnd(() => { if (timer !== undefined) clearTimeout(timer); batch = []; subscription.close(); });
  if (writer.closed) return;
  const { snapshot } = subscription;
  sent = snapshot.seq;
  const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId: null, threadId: null, lastEventId: `${snapshot.epoch}:${snapshot.seq}` };
  // The snapshot may be larger than what a stream lets a reader leave queued: it is the stream's opening.
  send([...framesOf(snapshot), ...early.filter((delta) => delta.seq > snapshot.seq).flatMap(framesOf)], replayed);
}

/** Project each frame at emission, including queued changes; removal ids may only name records this stream sent. */
function scopedChangeFrames(state: StudioRouteContext["state"], scope: Readonly<Record<string, string>> | undefined) {
  const seenRuns = new Set<string>(), seenThreads = new Set<string>(), seenInterrupts = new Set<string>();
  const threadAllowed = (id: string | null) => threadScopeCovers(id === null ? undefined : state.devStore.threads.get(id)?.metadata, scope);
  const runAllowed = (id: string) => runInThreadScope(state, id, scope);
  const removed = (ids: readonly string[], seen: Set<string>) => ids.filter(id => seen.delete(id));
  return (frame: StudioChangeFrame): StudioChangeFrame[] => {
    if (scope === undefined) return [frame];
    const runs = frame.runs.filter(run => runAllowed(run.id) && threadAllowed(run.threadId));
    const threads = frame.threads.filter(thread => threadAllowed(thread.id)).map(thread => {
      const runs = thread.runs.filter(run => runAllowed(run.id)).map(run => {
        const { parentRunId, relation, ...rest } = run;
        return parentRunId === undefined || !runAllowed(parentRunId) ? rest : { ...rest, parentRunId, ...(relation === undefined ? {} : { relation }) };
      });
      const last = runs.at(-1);
      return { ...thread, runs, runCount: runs.length, lastRunId: last?.id ?? null, lastRunStatus: last?.status ?? null, status: studioShownThread(runs).status };
    });
    const interrupts = frame.interrupts.filter(item => runAllowed(item.runId) && threadAllowed(item.threadId));
    for (const run of runs) seenRuns.add(run.id);
    for (const thread of threads) { seenThreads.add(thread.id); for (const run of thread.runs) seenRuns.add(run.id); }
    for (const item of interrupts) { if (item.status === "pending") seenInterrupts.add(item.id); else seenInterrupts.delete(item.id); }
    if (frame.kind === "studio.snapshot") return [{ ...frame, runs, threads, interrupts }];
    const body = { runs, threads, interrupts, removedRunIds: removed(frame.removedRunIds, seenRuns),
      removedThreadIds: removed(frame.removedThreadIds, seenThreads), removedInterruptIds: removed(frame.removedInterruptIds, seenInterrupts) };
    return Object.values(body).every(items => items.length === 0) ? [] : [{ ...frame, ...body }];
  };
}
