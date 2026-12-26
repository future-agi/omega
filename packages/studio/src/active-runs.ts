import type { ServerResponse } from "node:http";
import type { AgentWorkflowStreamEvent, JsonObject, WorkflowRunRecord } from "@omega/core";
import { parseStudioEvent, runFromRecord, studioEventFromCore, type StudioActiveRun, type StudioRun } from "@omega/studio-protocol";
import { StudioWorkerExited, isStudioWorkerExit } from "./worker/dev-control.js";

const MAX_SUBSCRIBER_BUFFER = 1_000_000;

/** A listener on one attempt's live events: each event with its stored seq, then the attempt's end. */
export interface StudioRunListener {
  event(json: JsonObject, seq: number): void;
  finish(error?: unknown): void;
}

/**
 * One runner attempt's live projection, keyed by the durable run id. `history` is the run's durable event
 * log before this attempt (default: the previous record's events); live ids continue it, so an SSE `id:` is
 * always the event's stored seq.
 */
export class ActiveStudioRun {
  snapshot: StudioActiveRun;
  readonly events: JsonObject[];
  private readonly subscribers = new Set<ServerResponse>();
  private readonly listeners = new Set<StudioRunListener>();
  private finished = false;
  private failure: unknown;

  /** `queued`: the id and creation time Studio gave a new run; `metadata`: published request fields, only for a new run. */
  constructor(
    event: AgentWorkflowStreamEvent, previous?: WorkflowRunRecord, history?: readonly JsonObject[],
    queued?: { readonly runId: string; readonly createdAt: string }, metadata?: JsonObject
  ) {
    this.events = (history ?? previous?.streamEvents ?? []).map(parseStudioEvent);
    // A resumed run keeps its record metadata, never a resume request's replacement or additions.
    const projected: Partial<StudioRun> = previous === undefined ? (metadata === undefined ? {} : { metadata }) : runFromRecord(previous);
    // A running attempt is neither paused, interrupted nor legacy, whatever the run was before it.
    const { pause: _pause, interruptedAt: _interruptedAt, origin: _origin, ...durable } = projected;
    this.snapshot = {
      ...durable,
      id: previous?.id ?? queued?.runId ?? event.workflowRunId,
      executionId: event.workflowRunId,
      eventOffset: this.events.length,
      workflowId: event.workflowId,
      traceId: event.traceId,
      createdAt: previous?.createdAt ?? queued?.createdAt ?? event.timestamp,
      startedAt: previous?.startedAt ?? event.timestamp,
      updatedAt: event.timestamp,
      endedAt: null,
      status: "running",
      output: null,
      supersteps: previous?.run.supersteps ?? 0,
      steps: [...(durable?.steps ?? [])],
      checkpoints: [...(durable?.checkpoints ?? [])],
      approvals: []
    };
  }

  emit(event: AgentWorkflowStreamEvent): void {
    this.emitJson(studioEventFromCore(event));
  }

  /** Fans out an event already projected (and, with `seq`, already appended to the run's event log). */
  emitJson(json: JsonObject, seq?: number): void {
    if (this.finished) return;
    if (seq !== undefined && seq !== this.events.length + 1) {
      throw new Error(`Studio event seq ${seq} does not follow the ${this.events.length} events this run has shown`);
    }
    // Snapshot fields use the same public projection as live frames, not the runner's internal values.
    const event = json as unknown as AgentWorkflowStreamEvent;
    this.events.push(json);
    this.snapshot = {
      ...this.snapshot,
      updatedAt: event.timestamp,
      supersteps: Math.max(this.snapshot.supersteps, (event.superstep ?? -1) + 1),
      ...(event.output === undefined ? {} : { output: event.output }),
      ...(event.step === undefined ? {} : { steps: [...this.snapshot.steps, event.step] }),
      ...(event.checkpoint === undefined || this.snapshot.checkpoints.some((cp) => cp.id === event.checkpoint?.id)
        ? {} : { checkpoints: [...this.snapshot.checkpoints, event.checkpoint] })
    };
    for (const res of this.subscribers) writeEvent(res, json, this.events.length);
    for (const listener of [...this.listeners]) listener.event(json, this.events.length);
  }

  /**
   * Listens from the next event on. Callers replay `events` and call this in the same synchronous step,
   * so no event falls between. Returns the unsubscribe; a finished attempt calls `finish` at once.
   */
  listen(listener: StudioRunListener): () => void {
    if (this.finished) { listener.finish(this.failure); return () => undefined; }
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribe(res: ServerResponse): void {
    openEvents(res);
    // Replay and registration are synchronous: no onEvent can fall into a gap.
    for (const [index, event] of this.events.entries()) writeEvent(res, event, index + 1);
    if (res.destroyed || res.writableEnded) return;
    this.subscribers.add(res);
    const remove = () => {
      this.subscribers.delete(res);
      res.off("close", remove);
      res.off("error", remove);
    };
    res.once("close", remove);
    res.once("error", remove);
  }

  finish(error?: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.failure = error;
    for (const res of this.subscribers) finishEvents(res, error);
    this.subscribers.clear();
    for (const listener of [...this.listeners]) listener.finish(error);
    this.listeners.clear();
  }
}

const LATE_SUBAGENT_RUNS = 200;
const LATE_SUBAGENT_EVENTS = 100;
/** The most JSON, in UTF-16 units, of all late events that are kept: 16 Mi. */
const LATE_SUBAGENT_MAX = 16 * 1024 * 1024;

/** Active work is not a durable core record. Failures retain only a bounded diagnostic. */
export class StudioRunRegistry {
  readonly active = new Map<string, ActiveStudioRun>();
  readonly failures = new Map<string, Error>();
  readonly controllers = new Set<AbortController>();
  /** The abort controller of the attempt executing each durable run id in this server. */
  readonly runControllers = new Map<string, AbortController>();
  readonly completions = new Set<Promise<unknown>>();
  /**
   * The terminal `studio.subagent` events that arrived after their run's attempt settled (the log is owner-fenced and
   * refuses them), by Studio run id. In memory only, so they last while this server runs: at most
   * LATE_SUBAGENT_RUNS runs, LATE_SUBAGENT_EVENTS events each, LATE_SUBAGENT_MAX in all, the oldest dropped first.
   */
  private readonly lateSubagents = new Map<string, { readonly events: JsonObject[]; readonly sizes: number[] }>();
  private lateSize = 0;
  // Only in-flight reads retain a token; completed runs and unrelated activity cannot grow/invalidate it.
  private readonly readers = new Map<string, Set<{ changed: boolean }>>();
  private readonly touched = new Set<(id: string) => void>();
  closing = false;
  abandoned = false;

  observeRead(id: string): { readonly changed: boolean; close(): void } {
    const token = { changed: false };
    const readers = this.readers.get(id) ?? new Set<{ changed: boolean }>();
    readers.add(token);
    this.readers.set(id, readers);
    return {
      get changed() { return token.changed; },
      close: () => {
        readers.delete(token);
        if (readers.size === 0 && this.readers.get(id) === readers) this.readers.delete(id);
      }
    };
  }

  touch(id: string): void {
    for (const reader of this.readers.get(id) ?? []) reader.changed = true;
    for (const listener of [...this.touched]) listener(id);
  }

  /** Called whenever an attempt starts or ends here (after `touch`). Returns the unsubscribe. */
  onTouch(listener: (id: string) => void): () => void {
    this.touched.add(listener);
    return () => { this.touched.delete(listener); };
  }

  /** Keeps one late terminal subagent event (its metadata) for `runId`. */
  addLateSubagent(runId: string, metadata: JsonObject): void {
    const held = this.lateSubagents.get(runId) ?? { events: [], sizes: [] };
    this.lateSubagents.delete(runId);
    const size = JSON.stringify(metadata).length;
    held.events.push(metadata);
    held.sizes.push(size);
    this.lateSize += size;
    while (held.events.length > LATE_SUBAGENT_EVENTS) { held.events.shift(); this.lateSize -= held.sizes.shift()!; }
    this.lateSubagents.set(runId, held);
    for (const [id, { sizes }] of this.lateSubagents) {
      if (id === runId || (this.lateSubagents.size <= LATE_SUBAGENT_RUNS && this.lateSize <= LATE_SUBAGENT_MAX)) break;
      this.lateSubagents.delete(id);
      for (const each of sizes) this.lateSize -= each;
    }
  }

  /** The late terminal subagent events held for `runId`, in the order they arrived. */
  lateSubagentEvents(runId: string): readonly JsonObject[] {
    return this.lateSubagents.get(runId)?.events ?? [];
  }

  track(completed: Promise<unknown>): void {
    this.completions.add(completed);
    void completed.finally(() => this.completions.delete(completed)).catch(() => undefined);
  }

  fail(id: string, error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    // Until its stack is read once, an error keeps the functions that were running, and with them the run.
    void failure.stack;
    this.failures.set(id, failure);
    while (this.failures.size > 100) this.failures.delete(this.failures.keys().next().value!);
  }

  /** Aborts the attempt executing `id` with `reason`; false when no attempt here executes it. */
  cancel(id: string, reason: Error): boolean {
    const controller = this.runControllers.get(id);
    if (controller === undefined || controller.signal.aborted) return controller !== undefined;
    controller.abort(reason);
    return true;
  }

  abort(): void {
    this.closing = true;
    // A graceful omega dev stop is a worker exit from the run's point of view. Marking the abort with the same
    // typed error as a crash makes run-execution leave the durable index Interrupted, so Continue remains available;
    // the old generic Error flowed through finalRun and persisted a terminal Failed record on SIGTERM.
    const error = new StudioWorkerExited(process.pid, null, "SIGTERM", "close");
    for (const controller of this.controllers) controller.abort(error);
    for (const run of this.active.values()) run.finish(error);
  }

  async drain(timeoutMs: number): Promise<void> {
    if (this.completions.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.allSettled([...this.completions]),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          this.abandoned = true;
          reject(new Error("Studio shutdown deadline exceeded; run/store settlement is unknown, not confirmed cancelled"));
        }, timeoutMs); })
      ]);
      // A run interrupted on the way out (its worker went away, or a tool call waited) is settled: interrupted.
      const failures = result.filter((item) => item.status === "rejected").map((item) => item.reason).filter((reason) => !isStudioWorkerExit(reason));
      if (failures.length > 0) throw new AggregateError(failures, "Studio could not finalize interrupted runs");
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
}

function openEvents(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store", connection: "keep-alive" });
  res.flushHeaders();
}

function writeEvent(res: ServerResponse, event: JsonObject, id?: number): void {
  if (res.destroyed || res.writableEnded) return;
  const candidate = typeof event.kind === "string" ? event.kind : "workflow.event";
  const kind = /^[A-Za-z0-9._-]+$/.test(candidate) ? candidate : "workflow.event";
  const frame = `${id === undefined ? "" : `id: ${id}\n`}event: ${kind}\ndata: ${JSON.stringify(event)}\n\n`;
  // Bound queued bytes including the next frame, not just bytes buffered beforehand.
  if (res.writableLength + Buffer.byteLength(frame) > MAX_SUBSCRIBER_BUFFER) { res.destroy(); return; }
  res.write(frame);
}

function finishEvents(res: ServerResponse, error?: unknown): void {
  writeEvent(res, error === undefined
    ? { kind: "studio.complete" }
    : { kind: "studio.error", error: error instanceof Error ? error.message : String(error) });
  res.end();
}

export function sendStoredEvents(res: ServerResponse, events: readonly JsonObject[]): void {
  const visible = events.map(parseStudioEvent);
  openEvents(res);
  visible.forEach((event, index) => writeEvent(res, event, index + 1));
  finishEvents(res);
}
