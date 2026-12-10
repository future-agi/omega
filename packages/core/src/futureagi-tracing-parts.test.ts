/**
 * TRACE-FI — a run sent in parts keeps its root span's timeline.
 *
 * A running trace idle for `flushIntervalMs` is sent in parts: the spans that have ended go at once, and the
 * run's `run.started` waits for the run's end, so the root span (`invoke_agent`) goes with the last part. The
 * root span's timeline holds one span event (a name and a time) per trace event of the run. These tests drive
 * the real sink, egress and encoder through a real idle flush, with the clock advanced by fake timers; only the
 * transport is a recorder.
 */

import { describe, expect, it, vi } from "vitest";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

const FLUSH_MS = 20;
/** The options every sink here shares. The encoder's options follow from them: the keys are its secret values. */
const SINK = { apiKey: "a", secretKey: "b", flushOnExit: false } as const;
const ENCODE = { secretValues: [SINK.apiKey, SINK.secretKey], projectName: "desk" } as const;
/** The sink keeps up to four timeline entries per `maxQueue` event. */
const KEPT_PER_QUEUED_EVENT = 4;
const OMITTED = "omega.trace.timeline_events_omitted";

interface WireSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly attributes: ReadonlyArray<{ key: string; value: { stringValue?: string; intValue?: string } }>;
  readonly events?: ReadonlyArray<{ name: string; timeUnixNano: string }>;
}

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject = {}, traceId = "trace-parts", runId = "run-parts"): TraceEvent {
  seq += 1;
  return { id: `evt_parts_${String(seq)}`, traceId, runId, kind, timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, seq)).toISOString(), data };
}

function recordingFetch(): { fetch: typeof globalThis.fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response("{}", { status: 200 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, bodies };
}

function spansOf(bodies: readonly string[]): WireSpan[] {
  return bodies.flatMap((body) => {
    const parsed = JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: WireSpan[] }> }> };
    return parsed.resourceSpans.flatMap((entry) => entry.scopeSpans.flatMap((scope) => scope.spans));
  });
}

function rootsOf(spans: readonly WireSpan[]): WireSpan[] {
  return spans.filter((span) => span.parentSpanId === undefined);
}

/** A root span's timeline as `[name, time]` pairs, in the order sent. */
function timelineOf(span: WireSpan | undefined): Array<[string, string]> {
  return (span?.events ?? []).map((item): [string, string] => [item.name, item.timeUnixNano]);
}

/** The timeline a root span carries for these events, as the encoder names and times them. */
function timelineFor(events: readonly TraceEvent[]): Array<[string, string]> {
  return [...events]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .map((item): [string, string] => [`omega.${item.kind}`, (BigInt(Date.parse(item.timestamp)) * 1_000_000n).toString()]);
}

function attributeOf(span: WireSpan | undefined, key: string): string | undefined {
  const found = span?.attributes.find((entry) => entry.key === key);
  return found?.value.stringValue ?? found?.value.intValue;
}

function byId(spans: readonly WireSpan[]): WireSpan[] {
  return [...spans].sort((a, b) => a.spanId.localeCompare(b.spanId));
}

/** Long enough for the idle sweep (it runs every FLUSH_MS) to find the trace idle at least once. */
async function goIdle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);
}

/**
 * A run with a model call, a tool call, a point span and events that have no span of their own, then a second
 * model call still open when the run goes idle; the rest of the run follows the idle flush.
 */
function slowRun(): { started: TraceEvent; open: TraceEvent; firstPart: TraceEvent[]; lastPart: TraceEvent[]; all: TraceEvent[] } {
  const started = event("run.started", { agentId: "desk" });
  const open = event("model.requested", { model: "acme:desk-1", turn: 2 });
  const firstPart = [
    started,
    event("guardrail.flagged", { guardrail: "pii" }),
    event("model.requested", { model: "acme:desk-1", turn: 1 }),
    event("model.responded", { model: "acme:desk-1", turn: 1 }),
    event("tool.started", { name: "lookup_order", callId: "call_1" }),
    event("tool.finished", { name: "lookup_order", callId: "call_1", ok: true }),
    event("context.compacted"),
    event("memory.recalled"),
    event("model.retry", { turn: 2 }),
    open
  ];
  const lastPart = [event("model.responded", { model: "acme:desk-1", turn: 2 }), event("guardrail.redacted"), event("run.finished", { agentId: "desk" })];
  return { started, open, firstPart, lastPart, all: [...firstPart, ...lastPart] };
}

/** Sends the run through a sink with an idle flush between its two parts; returns the bodies POSTed. */
async function sendInParts(run: ReturnType<typeof slowRun>): Promise<string[]> {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const { fetch, bodies } = recordingFetch();
  const sink = new FutureAgiTraceSink({ ...SINK, fetch, flushIntervalMs: FLUSH_MS });
  try {
    for (const item of run.firstPart) sink.record(item);
    await goIdle();
    expect(bodies).toHaveLength(1);
    for (const item of run.lastPart) sink.record(item);
    await sink.flush();
    return bodies;
  } finally {
    await sink.flush();
    sink.close();
    vi.useRealTimers();
  }
}

/** Sends the run through a sink that never goes idle: one part. */
async function sendWhole(events: readonly TraceEvent[]): Promise<string[]> {
  const { fetch, bodies } = recordingFetch();
  const sink = new FutureAgiTraceSink({ ...SINK, fetch, flushIntervalMs: 60_000 });
  try {
    for (const item of events) sink.record(item);
    await sink.flush();
    return bodies;
  } finally {
    sink.close();
  }
}

describe("a run sent in parts", () => {
  it("sends its root span once, with every timeline event once, as the run sent in one part", async () => {
    const run = slowRun();
    const parted = spansOf(await sendInParts(run));
    const whole = spansOf(await sendWhole(run.all));
    const roots = rootsOf(parted);
    expect(roots).toHaveLength(1);
    const root = roots[0]!;
    // Events that have no span of their own (a guardrail flag, a compaction, a retry) exist only here.
    expect(timelineOf(root)).toEqual(timelineFor(run.all));
    // The receiver attaches each part to the root span: one trace id, and every other span is its child.
    for (const span of parted) {
      expect(span.traceId).toBe(root.traceId);
      if (span !== root) expect(span.parentSpanId).toBe(root.spanId);
    }
    expect(new Set(parted.map((span) => span.spanId)).size).toBe(parted.length);
    expect(byId(parted)).toEqual(byId(whole));
  });

  it("sends the part that goes while the run is open as before: its ended spans, no root span", async () => {
    const run = slowRun();
    const bodies = await sendInParts(run);
    const sentFirst = run.firstPart.filter((item) => item !== run.started && item !== run.open);
    const before = encodeFutureAgiTrace(sentFirst, ENCODE, [run.started, run.open]);
    expect(before).toHaveLength(1);
    expect(bodies[0]).toBe(before[0]!.body);
    expect(rootsOf(spansOf([bodies[0]!]))).toEqual([]);
  });

  it("sends a run that is never idle in one request, exactly as before", async () => {
    const run = slowRun();
    const bodies = await sendWhole(run.all);
    const before = encodeFutureAgiTrace(run.all, ENCODE);
    expect(before).toHaveLength(1);
    expect(bodies).toEqual([before[0]!.body]);
  });

  it("past its bound keeps no more timeline entries, and the root span counts the ones it left out", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const maxQueue = 16;
    const bound = KEPT_PER_QUEUED_EVENT * maxQueue;
    const { fetch, bodies } = recordingFetch();
    const sink = new FutureAgiTraceSink({ ...SINK, fetch, flushIntervalMs: FLUSH_MS, maxQueue });
    try {
      const started = event("run.started", { agentId: "desk" }, "trace-bound", "run-bound");
      sink.record(started);
      const parts: TraceEvent[] = [];
      // Seven idle parts of ten events each: every part stays under maxQueue, together they pass the bound.
      for (let part = 0; part < 7; part += 1) {
        for (let index = 0; index < 10; index += 1) {
          const item = event("context.compacted", {}, "trace-bound", "run-bound");
          parts.push(item);
          sink.record(item);
        }
        await goIdle();
      }
      const finished = event("run.finished", { agentId: "desk" }, "trace-bound", "run-bound");
      sink.record(finished);
      await sink.flush();
      expect(sink.stats().dropped.queue_full).toBe(0);
      const roots = rootsOf(spansOf(bodies));
      expect(roots).toHaveLength(1);
      expect(timelineOf(roots[0])).toEqual(timelineFor([started, ...parts.slice(0, bound), finished]));
      expect(attributeOf(roots[0], OMITTED)).toBe(String(parts.length - bound));
    } finally {
      await sink.flush();
      sink.close();
      vi.useRealTimers();
    }
  });

  it("lets go of the timeline it kept for a run dropped unsent, so the next run has room", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const maxQueue = 16;
    const { fetch, bodies } = recordingFetch();
    const sink = new FutureAgiTraceSink({ ...SINK, fetch, flushIntervalMs: FLUSH_MS, maxQueue });
    try {
      // Run A fills the bound with its timeline, then is dropped unsent: the queue is full and its trace is the oldest.
      sink.record(event("run.started", { agentId: "desk" }, "trace-a", "run-a"));
      for (let part = 0; part < 7; part += 1) {
        for (let index = 0; index < 10; index += 1) sink.record(event("context.compacted", {}, "trace-a", "run-a"));
        await goIdle();
      }
      const startedB = event("run.started", { agentId: "desk" }, "trace-b", "run-b");
      const firstB = Array.from({ length: maxQueue - 1 }, () => event("context.compacted", {}, "trace-b", "run-b"));
      for (const item of [startedB, ...firstB]) sink.record(item);
      expect(sink.stats().dropped.queue_full).toBe(1);
      await goIdle();
      const finishedB = event("run.finished", { agentId: "desk" }, "trace-b", "run-b");
      sink.record(finishedB);
      await sink.flush();
      const roots = rootsOf(spansOf(bodies));
      expect(roots.map((span) => span.name)).toEqual(["invoke_agent desk"]);
      expect(timelineOf(roots[0])).toEqual(timelineFor([startedB, ...firstB, finishedB]));
      expect(attributeOf(roots[0], OMITTED)).toBeUndefined();
    } finally {
      await sink.flush();
      sink.close();
      vi.useRealTimers();
    }
  });
});
