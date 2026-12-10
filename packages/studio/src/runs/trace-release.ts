// The app's in-memory trace, given back run by run: one concern. Core records every event of a run into the app's
// trace sink, under several trace ids (the workflow run's, each agent step's runtime run's, each nested graph's).
// Studio keeps those events in its own run store and never reads the sink back, but an in-memory sink keeps them
// for the life of the process: all of them when the app constructs it without `maxEvents`, up to core's default
// bound (100,000 events) otherwise. A Studio server that runs for hours (`omega serve`, a long `omega dev`) grew by
// every run it served until the worker ran out of heap.
//
// So the sink's `record` is wrapped once (as Studio's other taps wrap it) to note, for the attempt executing the
// caller, every trace id recorded inside that attempt; when the attempt settles, each of those traces is cleared
// from every sink that keeps events in memory and clears by trace id (core's `InMemoryTraceSink`, or an object of
// its shape): the runtime's sink itself, or a child of a composite. A composite is how the sink looks when tracing
// is configured: Future AGI tracing wraps the app's sink with its own, and an OTLP endpoint gives the egress plus a
// bounded in-memory copy. Core's `CompositeTraceSink` keeps its children in a field named `sinks`, which is read
// here (trace-release.test.ts fails if that changes). An OTLP egress, a `FileTraceSink` (it keeps its events with
// no way to clear one trace, and core documents it as a debugging aid) or any other sink keeps what it keeps.
// Events recorded outside an attempt are left alone.

import { AsyncLocalStorage } from "node:async_hooks";
import type { TraceEvent, TraceSink } from "@omega/core";

/** A sink that keeps its events in memory and can drop one trace's (`InMemoryTraceSink`'s shape). */
export interface ClearableTraceSink extends TraceSink {
  readonly events: readonly unknown[];
  clear(traceId: string): void;
}

const attemptTraces = new AsyncLocalStorage<Set<string>>();
const tapped = new WeakSet<object>();

/** True for a sink that keeps its events in memory and can drop one trace's (`InMemoryTraceSink`'s shape). */
export function isClearableTraceSink(trace: TraceSink | undefined): trace is ClearableTraceSink {
  if (trace === undefined || trace === null || typeof trace !== "object") return false;
  const candidate = trace as Partial<ClearableTraceSink>;
  return typeof candidate.clear === "function" && Array.isArray(candidate.events);
}

/**
 * Runs one attempt's `body`; once it settles (resolved or rejected), every trace recorded inside it is cleared from
 * `trace` when that sink keeps events in memory. Does nothing more than `body()` for any other sink.
 */
export async function releasingStudioTraces<T>(trace: TraceSink | undefined, body: () => Promise<T>): Promise<T> {
  const targets = inMemorySinks(trace);
  if (trace === undefined || targets.length === 0 || !tap(trace)) return body();
  const ids = new Set<string>();
  try { return await attemptTraces.run(ids, body); }
  finally {
    // A trace id that is empty would make `clear` drop every trace: those are never noted, so never cleared.
    for (const target of targets) {
      for (const id of ids) {
        try { target.clear(id); } catch { /* the sink refused: its events stay, as they would without Studio */ }
      }
    }
  }
}

/** The sinks in `trace` that keep events in memory: itself, or a composite's children (a few levels deep). */
export function inMemorySinks(trace: TraceSink | undefined, depth = 0): ClearableTraceSink[] {
  if (isClearableTraceSink(trace)) return [trace];
  const children = trace === undefined || trace === null ? undefined : (trace as { readonly sinks?: unknown }).sinks;
  if (depth >= 3 || !Array.isArray(children)) return [];
  return children.flatMap((child) => inMemorySinks(child as TraceSink, depth + 1));
}

/** Wraps `trace.record` once; false when the sink cannot be wrapped (frozen), so nothing is noted or cleared. */
function tap(trace: TraceSink): boolean {
  if (tapped.has(trace)) return true;
  const record = trace.record.bind(trace);
  try {
    (trace as { record: TraceSink["record"] }).record = (event: TraceEvent) => {
      const ids = attemptTraces.getStore();
      if (ids !== undefined && typeof event?.traceId === "string" && event.traceId !== "") ids.add(event.traceId);
      return record(event);
    };
  } catch { return false; }
  tapped.add(trace);
  return true;
}
