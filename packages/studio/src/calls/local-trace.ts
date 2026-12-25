// A run's local trace: one concern, storage. Every event Studio records for a run that says when something began or
// ended (the run, its steps, its model and tool calls) is also written as a core `TraceEvent` to the run's own trace
// file, `traces/<runId>.json` in the dev store's sidecars, through core's `FileTraceSink` (a JSON array, one event per
// line; other Omega tools read the same format). Each event names the Studio attempt that recorded it: a run is one
// or more attempts (a Continue or a decision's resume starts another, under a new workflow run id), and only the
// executor knows which attempt an event belongs to. A trace holds ids, counts and labels, never content: what a
// call said stays on the content lane. Writing is best effort and never fails a run. A dev store in memory keeps
// its traces in memory. Owned trace files whose run is gone (retention, a deleted thread) are removed at startup.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createId, FileTraceSink, InMemoryTraceSink, type JsonObject, type TraceEvent, type TraceEventKind } from "@omega/core";
import { STUDIO_MODEL_CALL_EVENT_KIND } from "@omega/studio-protocol";
import { studioSidecarRoot } from "../datasets/files.js";
import { redactUnknownCredentialsInValue } from "../http/redaction.js";

/** The event kinds a trace keeps. */
const TRACED = new Set<string>([
  "workflow.started", "workflow.finished", "workflow.failed", "workflow.waiting",
  "workflow.step.started", "workflow.step.finished", "workflow.step.failed", "workflow.step.waiting", "workflow.step.retrying",
  "studio.tool.started", "studio.tool.progress", "studio.tool.finished", STUDIO_MODEL_CALL_EVENT_KIND
]);
/** Trace sinks kept open for writing; older ones are dropped (a later write opens the file again). */
const OPEN_SINKS = 32;

type Sink = { record(event: TraceEvent): Promise<void> | void; list(traceId?: string): Promise<TraceEvent[]> | TraceEvent[] };

export class StudioLocalTrace {
  private readonly sinks = new Map<string, Sink>();
  /** Writes still on their way to a file. */
  private readonly writing = new Set<Promise<unknown>>();

  /** `directory`: where trace files go; undefined keeps every trace in memory (a `:memory:` dev store). */
  private constructor(readonly directory: string | undefined) {}

  /** The traces belonging to the dev store at `location`, or memory for `:memory:`. */
  static forStore(location: string): StudioLocalTrace {
    return new StudioLocalTrace(location === ":memory:" ? undefined : studioTraceDirectory(location));
  }

  /** Writes the trace event for one recorded event of `runId` by `attempt`, when it is one a trace keeps. Never throws. */
  record(runId: string, event: JsonObject, attempt?: string): void {
    const traced = traceEventOf(runId, event, attempt);
    if (traced === undefined) return;
    try {
      const write = this.write(runId, traced).catch(() => undefined);
      this.writing.add(write);
      void write.finally(() => this.writing.delete(write));
    } catch { /* a trace is best effort */ }
  }

  /** Resolves once every write made so far, and every write made while waiting, has reached its file (a server closing). */
  async flush(): Promise<void> {
    while (this.writing.size > 0) await Promise.allSettled([...this.writing]);
  }

  /** Resolves once every write made so far has reached its file; later writes are not waited for (a read). */
  async written(): Promise<void> {
    await Promise.allSettled([...this.writing]);
  }

  /** The run's trace events, oldest first (none when it has no trace file). */
  async read(runId: string): Promise<TraceEvent[]> {
    if (this.directory !== undefined && !existsSync(this.file(runId))) return [];
    const list = () => this.sink(runId).list();
    const events = this.directory === undefined ? await list() : await withoutFolder(this.file(runId), list);
    return events.filter((event) => event.runId === runId);
  }

  /**
   * Writes `from`'s trace events as `to`'s (a thread copy), each passed through `rename` first and given a new event id,
   * so the copy's trace says what the original's did. Best effort, as every trace write is: never throws.
   */
  async copy(from: string, to: string, rename: (event: TraceEvent) => TraceEvent): Promise<void> {
    try {
      await this.written();
      for (const event of await this.read(from)) await this.write(to, { ...rename(event), id: createId("trace_event"), runId: to });
    } catch { /* a trace is best effort */ }
  }

  /** Removes only explicitly owned trace files of runs `exists` does not know. Legacy/unowned files stay. */
  sweep(exists: (runId: string) => boolean): number {
    if (this.directory === undefined || !existsSync(this.directory)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.directory)) {
      if (!name.startsWith(".") || !name.endsWith(".studio-owned")) continue;
      const marker = path.join(this.directory, name);
      let runId: unknown;
      try { runId = (JSON.parse(readFileSync(marker, "utf8")) as { runId?: unknown } | null)?.runId; } catch { continue; }
      if (typeof runId !== "string" || marker !== this.ownershipFile(runId) || !this.ownsFile(runId) || exists(runId)) continue;
      rmSync(this.file(runId), { force: true });
      rmSync(marker, { force: true });
      this.sinks.delete(runId);
      removed += 1;
    }
    return removed;
  }

  private async write(runId: string, event: TraceEvent): Promise<void> {
    const owned = this.directory !== undefined && this.createOwnedFile(runId);
    await this.sink(runId).record(event);
    // FileTraceSink may atomically replace the file on its first write. Record that new identity only
    // when we already owned it; reading or appending a legacy trace never claims it for cleanup.
    if (owned) this.rememberOwnership(runId);
  }

  private createOwnedFile(runId: string): boolean {
    mkdirSync(this.directory!, { recursive: true, mode: 0o700 });
    try { writeFileSync(this.file(runId), "[]\n", { flag: "wx", mode: 0o600 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return this.ownsFile(runId);
    }
    this.rememberOwnership(runId);
    return true;
  }

  private ownershipFile(runId: string): string {
    return path.join(this.directory!, `.${path.basename(this.file(runId))}.studio-owned`);
  }

  private rememberOwnership(runId: string): void {
    const file = lstatSync(this.file(runId));
    if (!file.isFile()) return;
    writeFileSync(this.ownershipFile(runId), JSON.stringify({ runId, dev: file.dev, ino: file.ino }), { mode: 0o600 });
  }

  private ownsFile(runId: string): boolean {
    try {
      const owner = JSON.parse(readFileSync(this.ownershipFile(runId), "utf8")) as { runId?: unknown; dev?: unknown; ino?: unknown } | null;
      const file = lstatSync(this.file(runId));
      // A file replaced outside Studio is no longer ours, even if its old marker is still present.
      return file.isFile() && owner?.runId === runId && owner.dev === file.dev && owner.ino === file.ino;
    } catch { return false; }
  }

  private sink(runId: string): Sink {
    const open = this.sinks.get(runId);
    if (open !== undefined) {
      this.sinks.delete(runId);
      this.sinks.set(runId, open);
      return open;
    }
    const sink: Sink = this.directory === undefined ? new InMemoryTraceSink() : new FileTraceSink(this.file(runId));
    this.sinks.set(runId, sink);
    // Memory traces are the only copy: never drop one. File sinks reopen from their file.
    if (this.directory !== undefined && this.sinks.size > OPEN_SINKS) this.sinks.delete(this.sinks.keys().next().value!);
    return sink;
  }

  private file(runId: string): string {
    return path.join(this.directory!, `${runId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
  }
}

/** This store's `traces/` folder (the legacy sibling folder only for the default store). */
export function studioTraceDirectory(storeLocation: string): string {
  return path.join(studioSidecarRoot(storeLocation), "traces");
}

/** The core trace event for one Studio event recorded by `attempt`: times, ids, counts and labels only. */
export function traceEventOf(runId: string, event: JsonObject, attempt?: string): TraceEvent | undefined {
  const kind = typeof event.kind === "string" ? event.kind : "";
  if (!TRACED.has(kind)) return undefined;
  const metadata = (event.metadata ?? {}) as Record<string, unknown>;
  const data: Record<string, unknown> = {
    nodeId: event.nodeId ?? null, workflowRunId: event.workflowRunId ?? null, ...(attempt === undefined ? {} : { attempt })
  };
  const tool = metadata.toolCall as Record<string, unknown> | undefined;
  if (kind.startsWith("studio.tool.") && tool !== undefined) {
    Object.assign(data, pick(tool, ["callId", "toolName", "source", "tag", "ok", "ran", "error", "durationMs"]));
  }
  const model = metadata.modelCall as Record<string, unknown> | undefined;
  if (kind === STUDIO_MODEL_CALL_EVENT_KIND && model !== undefined) {
    if (Object.hasOwn(metadata, "parentToolCallId") && typeof metadata.parentToolCallId === "string") data.parentToolCallId = metadata.parentToolCallId;
    const usage = (model.usage ?? null) as Record<string, unknown> | null;
    Object.assign(data, pick(model, ["callId", "model", "turn", "startedAt", "durationMs"]), {
      ...(Object.hasOwn(model, "status") && model.status === "failed" ? { status: "failed" } : {}),
      inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
      ...(typeof usage?.reasoningTokens === "number" ? { reasoningTokens: usage.reasoningTokens } : {}),
      toolCalls: Array.isArray(model.toolCalls) ? model.toolCalls.length : 0
    });
  }
  const step = event.step as Record<string, unknown> | undefined;
  if (step !== undefined) Object.assign(data, { status: Object.hasOwn(step, "status") ? step.status ?? null : null, ...(typeof step.error === "string" ? { error: step.error } : {}) });
  if (typeof event.error === "string") data.error = event.error;
  return {
    id: createId("trace_event"), traceId: typeof event.traceId === "string" ? event.traceId : runId, runId,
    kind: kind as TraceEventKind, timestamp: typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString(),
    data: redactUnknownCredentialsInValue(JSON.parse(JSON.stringify(data))) as JsonObject
  };
}

function pick(from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withoutFolder } from "../file-error.js";
