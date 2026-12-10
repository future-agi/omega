// `GET /studio/v1/threads/{threadId}/stream`: every run on a thread as one SSE stream that stays open.
// Each event frame's id is `runId:seq` and its data `{runId, seq, event}`; a run's `studio.end` envelope
// says how it stopped. `Last-Event-ID: <runId>:<seq>` resumes inside that run and replays every later run of
// the thread; an unknown id replays the thread from its first run. Runs started later join the stream live.
// Options: `streamMode` (with `subgraphs`) sends each event as a run stream's mode frames, the id still `runId:seq`;
// `untilIdle=true` ends the stream once its runs have ended; `cancelOnDisconnect=true` cancels a run the client leaves.

import {
  parseStudioStreamModes, parseThreadEventId, StudioProtocolError, threadEventId, type StudioStreamReplayed, type StudioThreadStreamEvent
} from "@omega/studio-protocol";
import type { ActiveStudioRun } from "../active-runs.js";
import type { StudioRouteContext } from "../routes/route.js";
import { threadFromState } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { StudioReviewerNotesRead } from "../content-lane/reviewer-notes.js";
import { followStudioRun, type StudioRunFollower } from "./run-follow.js";
import { StudioSseWriter } from "./sse-writer.js";
import { cancelStudioRunIfLive } from "./modes/disconnect.js";
import { createAgentAnswerTracker } from "./modes/agent-answer.js";
import { primeAgentAnswers, studioModeFrames, tracksAgentAnswers } from "./modes/frames.js";
import { priorChat } from "../threads/thread-messages.js";
import { orderedPrior } from "./ordered-prior.js";

/** A boolean query flag: absent is false; anything but true or false is a 400 naming it. */
function flag(params: URLSearchParams, name: string): boolean {
  const value = params.get(name);
  if (value === null || value === "false") return false;
  if (value === "true") return true;
  throw new StudioProtocolError("invalid_request", `${name} must be true or false`, 400, { parameter: name });
}

/**
 * Options beyond the raw envelope stream. `streamMode` (with `subgraphs`) sends each event as the mode frames of a run stream, the
 * id still `runId:seq`. `untilIdle=true` closes after replay and the last followed run; `afterLive` requires live work before
 * closing. `cancelOnDisconnect=true` cancels the runs executing when the client leaves before the server closes the stream.
 */
export function threadStreamRequest(context: Pick<StudioRouteContext, "url">) {
  const params = context.url.searchParams;
  const untilIdle = params.get("untilIdle");
  if (untilIdle !== null && untilIdle !== "true" && untilIdle !== "false" && untilIdle !== "afterLive") {
    throw new StudioProtocolError("invalid_request", "untilIdle must be true, false, or afterLive", 400, { parameter: "untilIdle" });
  }
  return { modes: parseStudioStreamModes(params), untilIdle, cancelOnDisconnect: flag(params, "cancelOnDisconnect") };
}

/**
 * On a run store URL the thread's links are in Postgres and a run may be linked, executed and ended by another server, so
 * this server asks for them: the thread's run ids are read again every THREAD_LINK_POLL_MS (a run's own events are polled by
 * its follower, runs/run-follow.ts), and a stream is closed after THREAD_STREAM_MAX_MS, when the client reconnects with
 * its Last-Event-ID and loses nothing.
 */
export const THREAD_LINK_POLL_MS = 500;
export const THREAD_STREAM_MAX_MS = 30 * 60_000;
/** Runs this stream has asked about and found on another thread, so a busy server's runs are asked about once each. */
const FOREIGN_RUNS_KEPT = 4096;

export async function serveThreadStream(context: StudioRouteContext, threadId: string): Promise<void> {
  const { req, state } = context;
  // On a run store URL the thread is in the run store (Postgres); the local file holds none.
  const external = state.devStore.runStoreExternal;
  const { modes, untilIdle, cancelOnDisconnect } = threadStreamRequest(context);
  if (external) await threadFromRecords(state, threadId);
  else threadFromState(state, threadId);
  const header = req.headers["last-event-id"];
  const resume = typeof header === "string" && header.trim() !== "" ? parseThreadEventId(header.trim()) : undefined;
  if (typeof header === "string" && header.trim() !== "" && resume === undefined) {
    throw new StudioProtocolError("invalid_request", "Last-Event-ID on a thread stream is <runId>:<seq>", 400, { header: "last-event-id" });
  }
  const writer = new StudioSseWriter(context.reply.stream(), state.heartbeatMs, state.streams);
  if (!writer.start()) return;
  interface RunSlot {
    after: number;
    attempt: ActiveStudioRun | undefined;
    follower: StudioRunFollower | undefined;
    generation: number;
    settleReplay?: () => void;
    stopStamp?: string;
    replayEnd?: () => void;
  }
  const notes = state.calls?.contentLane === "off" ? new StudioReviewerNotesRead(state) : undefined;
  const slots = new Map<string, RunSlot>();
  const pending = new Set<string>();
  let lastEventId: string | null = resume === undefined ? null : threadEventId(resume.runId, resume.seq);
  let replaying = true;
  let drainingLinks = false;
  let followedLive = false;
  const deferred: Array<() => void> = [];
  let deferredBytes = 0;
  // Each follower reaches its own replay cut. Hold its subsequent events behind the thread-wide marker.
  function afterReplay(bytes: number, send: () => void): void {
    if (!replaying) { send(); return; }
    deferredBytes += bytes + 128;
    if (deferredBytes > 1_000_000) {
      endedByServer = true;
      writer.event(undefined, "studio.error", { kind: "studio.error", runId: null, error: "The thread replay buffer is full; reconnect with Last-Event-ID." });
      writer.end();
      return;
    }
    deferred.push(send);
  }
  function remember(runId: string, after = 0): void {
    if (!slots.has(runId)) slots.set(runId, {
      after, attempt: state.reads.registry.active.get(runId), follower: undefined, generation: 0
    });
  }
  // Subscribe before replay can yield; coalesce starts even if their attempts finish during replay.
  // On a run store URL a run can be told before the thread's own runs are read: it waits until their cursors are seeded.
  const early = new Set<string>();
  let seeded = !external;
  const linked = (runId: string) => {
    if (writer.closed || slots.has(runId)) return;
    if (!seeded) { early.add(runId); return; }
    remember(runId);
    followedLive = true;
    if (replaying || drainingLinks) pending.add(runId); else void follow(runId, true);
  };
  // A run started here and linked in Postgres is asked about once, when its attempt is first touched; one started on
  // another server is found by the poll.
  const foreign = new Set<string>();
  const stopLinks = external ? watchStoredLinks(state, threadId, linked) : state.devStore.threads.onRunLinked(threadId, linked);
  const stopTouches = state.reads.registry.onTouch((runId) => {
    const slot = slots.get(runId);
    if (external && slot === undefined && !writer.closed && !foreign.has(runId)) {
      void state.devStore.records.threads.linkOf(runId).then((link) => {
        if (link?.threadId === threadId) linked(runId);
        else { if (foreign.size >= FOREIGN_RUNS_KEPT) foreign.clear(); foreign.add(runId); }
      }, () => undefined); // The store was unavailable: the poll finds the run.
    }
    if (writer.closed || slot === undefined) return;
    const attempt = state.reads.registry.active.get(runId);
    if (attempt === undefined) { slot.attempt = undefined; return; }
    if (attempt === slot.attempt) return;
    followedLive = true;
    if (replaying || drainingLinks) pending.add(runId); else void follow(runId, true);
  });
  let endedByServer = false;
  const idle = (): boolean => !writer.closed && !replaying && !drainingLinks && pending.size === 0 && [...slots.values()].every((slot) => slot.follower === undefined);
  const endWhenIdle = (): void => {
    if (!(untilIdle === "true" || (untilIdle === "afterLive" && followedLive)) || !idle()) return;
    endedByServer = true;
    writer.end();
  };
  // A stream on a run store URL ends after a bounded time; the client resumes it with Last-Event-ID.
  const lifetime = external ? setTimeout(() => writer.end(), THREAD_STREAM_MAX_MS) : undefined;
  lifetime?.unref();
  writer.onEnd(() => {
    // A client that leaves while a run it follows still executes takes that run with it, when it asked to.
    if (cancelOnDisconnect && !endedByServer) for (const [runId, slot] of slots) if (slot.follower !== undefined) cancelStudioRunIfLive(state, runId);
    if (lifetime !== undefined) clearTimeout(lifetime);
    stopLinks(); stopTouches();
    for (const slot of slots.values()) {
      slot.generation += 1;
      slot.settleReplay?.();
      slot.follower?.stop();
      slot.follower = undefined;
      slot.attempt = undefined;
    }
    slots.clear(); pending.clear(); deferred.length = 0;
  });
  /** A run's frames in `values` carry the thread's turns before it (chat-messages-state.ts), read when its first event arrives. */
  function follow(runId: string, refresh = false): Promise<void> {
    const slot = slots.get(runId);
    if (slot === undefined || writer.closed) return Promise.resolve();
    pending.delete(runId);
    const generation = ++slot.generation;
    const previous = slot.follower;
    slot.follower = undefined;
    slot.settleReplay?.();
    previous?.stop();
    slot.attempt = state.reads.registry.active.get(runId);
    let finished = false;
    const stored = new Promise<void>((resolve) => { slot.settleReplay = resolve; });
    const current = () => !writer.closed && !finished && slot.generation === generation;
    let storedSent = false;
    let live = false;
    const fail = (error: unknown) => {
      if (!current()) return;
      release();
      const message = error instanceof StudioProtocolError ? error.message : "the run's stream could not be read";
      const send = () => {
        endedByServer = true;
        writer.event(undefined, "studio.error", { kind: "studio.error", runId, error: message });
        writer.end();
      };
      if (storedSent) afterReplay(Buffer.byteLength(message), send); else send();
    };
    const ordered = orderedPrior(modes !== undefined && modes.modes.includes("values") ? () => priorChat(state, threadId, runId) : undefined, fail);
    const release = () => {
      finished = true;
      slot.settleReplay?.();
      const handle = slot.follower;
      slot.follower = undefined;
      if (!state.reads.registry.active.has(runId)) slot.attempt = undefined;
      handle?.stop();
    };
    const answers = tracksAgentAnswers(modes, state.calls?.contentLane) ? createAgentAnswerTracker() : undefined;
    const follower = followStudioRun(state, runId, slot.after, {
      ...(answers === undefined ? {} : { prime: (event) => ordered.notice(() => { if (current()) primeAgentAnswers(answers, event); }) }),
      event: (seq, event) => ordered.event((prior) => {
        if (!current() || seq <= slot.after) return;
        slot.after = seq;
        const id = threadEventId(runId, seq);
        const envelope: StudioThreadStreamEvent = { runId, seq, event };
        const frames = modes === undefined
          ? [{ id, kind: String(event.kind ?? "workflow.event"), data: { ...envelope } }]
          : studioModeFrames(runId, seq, event, modes, answers, prior).map((frame, index, framed) => ({
            id: index === framed.length - 1 ? id : undefined, kind: frame.mode,
            data: { ...frame, ns: frame.ns === null ? null : [...frame.ns] }
          }));
        if (frames.length === 0) return;
        const send = () => { lastEventId = id; writer.events(frames); };
        if (storedSent && replaying) afterReplay(Buffer.byteLength(JSON.stringify(frames)), send);
        else send();
      }),
      live: () => ordered.notice(() => { if (current()) { live = true; followedLive = true; } }),
      replayed: () => ordered.notice(() => {
        if (!current()) return;
        storedSent = true;
        slot.settleReplay?.();
      }),
      end: (status, outputTruncation) => ordered.notice(() => {
        if (!current()) return;
        const stamp = `${status}:${slot.after}`;
        release();
        if (slot.stopStamp !== stamp) {
          slot.stopStamp = stamp;
          const send = () => writer.event(undefined, "studio.end", {
            kind: "studio.end", runId, status, ...(outputTruncation === undefined ? {} : { outputTruncation })
          });
          if (replaying && !live) slot.replayEnd = send;
          else afterReplay(Buffer.byteLength(runId), send);
        }
        endWhenIdle();
      }),
      error: (message) => ordered.notice(() => {
        if (!current()) return;
        release();
        const send = () => writer.event(undefined, "studio.error", { kind: "studio.error", runId, error: message });
        if (storedSent) afterReplay(Buffer.byteLength(message), send); else send();
        endWhenIdle();
      })
    }, notes === undefined ? undefined : { read: notes, threadId, refresh });
    // Replay, end, or writer closure may run synchronously before this handle exists.
    if (current()) slot.follower = follower; else follower.stop();
    // The follower can finish reading before its queued frames reach the writer.
    void follower.ready.catch(fail);
    return stored;
  }
  // On a run store URL a read that fails after the response head was sent ends the stream: the client resumes with its Last-Event-ID.
  try {
    const runs = external ? await state.devStore.records.threads.runsOf(threadId) : state.devStore.threads.runsOf(threadId);
    if (external && writer.closed) return; // The client left while the store answered: onEnd already let every slot go.
    const from = resume === undefined ? 0 : Math.max(0, runs.indexOf(resume.runId));
    // Seed every cursor before yielding, including the deliberately skipped historical prefix.
    for (const [index, runId] of runs.entries()) {
      remember(runId, index < from ? 0 : resume !== undefined && runId === resume.runId ? resume.seq : 0);
      if (index >= from && slots.get(runId)?.attempt !== undefined) followedLive = true;
    }
    // Runs told while the thread's runs were being read join now, after their cursors.
    seeded = true;
    for (const runId of early) linked(runId);
    early.clear();
    // Every slot exists before the first await; the prefix's cursors then move to each run's stored end (the event log
    // is read through the async run store). Replay, and any follow a touch queued meanwhile, starts only after this.
    for (const [index, runId] of runs.entries()) {
      if (index >= from) break;
      const count = await state.devStore.runStore.events.count(runId);
      if (writer.closed) return; // The client left while the store answered: onEnd already let every slot go.
      const slot = slots.get(runId);
      if (slot !== undefined) slot.after = Math.max(slot.after, count);
    }
    for (const [index, runId] of runs.entries()) {
      if (index < from) continue;
      await follow(runId);
    }
    if (writer.closed) return;
    drainingLinks = true;
    replaying = false;
    const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId: null, threadId, lastEventId };
    writer.event(undefined, replayed.kind, { ...replayed });
    for (const slot of slots.values()) {
      slot.replayEnd?.();
      delete slot.replayEnd;
    }
    for (const send of deferred) send();
    deferred.length = 0;
    // Catch up new links in order before switching to direct attachment. Their live followers run independently.
    while (pending.size > 0 && !writer.closed) await follow(pending.values().next().value!, true);
    drainingLinks = false;
    endWhenIdle();
  } catch (error) {
    if (!external) throw error;
    writer.end();
  }
}

/**
 * The thread's runs on a run store URL, as the local thread store's `onRunLinked` tells them: the thread's run ids are read
 * every THREAD_LINK_POLL_MS (one indexed read of the thread's own links), and each run id the stream has not met is told to
 * `linked`. The first read waits one interval: the stream reads the thread's runs itself, after this is set up. A failed read is
 * asked again on the next tick. Returns what stops it.
 */
function watchStoredLinks(state: StudioRouteContext["state"], threadId: string, linked: (runId: string) => void): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seen = "";
  const tick = async (): Promise<void> => {
    timer = undefined;
    try {
      const runs = await state.devStore.records.threads.runsOf(threadId);
      const signature = runs.join(",");
      if (signature !== seen && !stopped) {
        seen = signature;
        for (const runId of runs) linked(runId);
      }
    } catch { /* the store was unavailable: the next tick asks again */ }
    if (!stopped) { timer = setTimeout(() => void tick(), THREAD_LINK_POLL_MS); timer.unref(); }
  };
  timer = setTimeout(() => void tick(), THREAD_LINK_POLL_MS);
  timer.unref();
  return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); };
}
