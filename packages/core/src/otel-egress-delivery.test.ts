/**
 * TRACE-FI — the egress transport's pluggable encoding and retry policy.
 *
 * The Future AGI sink reuses `OtelEgressSink`'s per-trace buffering, bounded queue and exit flush,
 * and replaces only what goes in the POST and how a failed POST is retried. These tests pin those
 * two seams; `otel-egress.test.ts` pins that the defaults did not move.
 */

import { describe, expect, it, vi } from "vitest";
import { OtelEgressSink } from "./otel-egress.js";
import type { TraceEvent } from "./types.js";

let seq = 0;

function event(overrides: Partial<TraceEvent> = {}): TraceEvent {
  seq += 1;
  return {
    id: `evt_${String(seq)}`,
    traceId: "trace-1",
    runId: "run-1",
    kind: "memory.recalled",
    timestamp: new Date(Date.UTC(2026, 8, 2, 0, 0, seq)).toISOString(),
    data: {},
    ...overrides
  } as TraceEvent;
}

/** One turn of the event loop: a delivery started by `record` has encoded by then. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function scriptedFetch(statuses: Array<number | "throw">): {
  fetch: typeof globalThis.fetch;
  calls: Array<{ url: string; body: string; signal: unknown }>;
} {
  const calls: Array<{ url: string; body: string; signal: unknown }> = [];
  const fetch = vi.fn(async (url: unknown, init?: { body?: unknown; signal?: unknown }) => {
    calls.push({ url: String(url), body: String(init?.body ?? ""), signal: init?.signal });
    const status = statuses[Math.min(calls.length - 1, statuses.length - 1)] ?? 200;
    if (status === "throw") throw new Error("connection refused");
    return { ok: status >= 200 && status < 300, status } as Response;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

describe("encodeTrace replaces the request body, nothing else", () => {
  it("posts every body the encoder returns for a completed trace and counts their spans", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const encoded: TraceEvent[][] = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318/tracer/v1/traces",
      fetch,
      encodeTrace: (events) => {
        encoded.push([...events]);
        return [
          { body: JSON.stringify({ part: 1 }), spanCount: 2 },
          { body: JSON.stringify({ part: 2 }), spanCount: 1 }
        ];
      }
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(encoded).toHaveLength(1);
    expect(encoded[0]?.map((item) => item.kind)).toEqual(["run.started", "run.finished"]);
    expect(calls.map((call) => call.body)).toEqual(['{"part":1}', '{"part":2}']);
    expect(calls[0]?.url).toBe("http://collector:4318/tracer/v1/traces");
    expect(sink.stats().exported).toBe(3);
    sink.close();
  });

  it("counts an encoder that throws as a drop and never throws into the caller", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch,
      encodeTrace: () => {
        throw new Error("cannot encode");
      }
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    expect(() => sink.record(event({ kind: "run.finished", data: {} }))).not.toThrow();
    await sink.flush();
    expect(calls).toHaveLength(0);
    expect(sink.stats().dropped.post_failed).toBe(2);
    sink.close();
  });
});

describe("the run that ends never waits on encoding", () => {
  it("returns from record(run.finished) before the trace is encoded; flush() waits for it", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const encode = vi.fn(() => [{ body: "{}", spanCount: 1 }]);
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", fetch, encodeTrace: encode });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await Promise.resolve(); // the runtime's own `await record(...)` continuation
    expect(encode).not.toHaveBeenCalled();
    await sink.flush();
    expect(encode).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    sink.close();
  });
});

describe("an encoder may hold events back until the trace's next delivery", () => {
  it("keeps another trace whole when it finishes while an earlier idle POST is pending", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { fetch, calls } = scriptedFetch([200]);
    let finishPost!: () => void;
    const pendingPost = new Promise<void>((resolve) => { finishPost = resolve; });
    const sink = new OtelEgressSink({
      flushOnExit: false, endpoint: "http://127.0.0.1:4318", flushIntervalMs: 10,
      fetch: async (...args) => {
        const response = await fetch(...args);
        if (calls.length === 1) await pendingPost;
        return response;
      },
      encodeTrace: (events, { final }) => {
        const hold = !final && !events.some((item) => item.kind === "run.finished")
          ? events.filter((item) => item.kind === "model.requested") : [];
        const sent = events.filter((item) => !hold.includes(item));
        return { requests: sent.length ? [{ body: JSON.stringify(sent.map((item) => item.kind)), spanCount: sent.length }] : [], hold };
      }
    });
    try {
      sink.record(event({ traceId: "blocked", kind: "memory.recalled" }));
      sink.record(event({ traceId: "live", kind: "model.requested", data: { turn: 1 } }));
      await vi.advanceTimersByTimeAsync(11);
      await nextTurn();
      expect(calls).toHaveLength(1);
      sink.record(event({ traceId: "live", kind: "model.responded", data: { turn: 1 } }));
      sink.record(event({ traceId: "live", kind: "run.finished" }));
      finishPost();
      await sink.flush();
      expect(calls.map((call) => JSON.parse(call.body))).toEqual([
        ["memory.recalled"], ["model.requested", "model.responded", "run.finished"]
      ]);
      expect(sink.stats().queued).toBe(0);
    } finally {
      finishPost();
      await sink.flush();
      sink.close();
      vi.useRealTimers();
    }
  });

  it("re-buffers held events, counts them as queued, offers them again once idle, and never holds on flush", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const offered: Array<{ kinds: string[]; final: boolean }> = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318/tracer/v1/traces",
      fetch,
      flushIntervalMs: 10,
      encodeTrace: (events, { final }) => {
        offered.push({ kinds: events.map((item) => item.kind), final });
        const hold = final ? [] : events.filter((item) => item.kind === "model.requested");
        const sent = events.length - hold.length;
        return { requests: sent > 0 ? [{ body: JSON.stringify({ sent }), spanCount: sent }] : [], hold };
      }
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      sink.record(event({ kind: "model.requested", data: { turn: 1 } }));
      sink.record(event({ kind: "memory.recalled" }));
      // Finish each scheduled sweep before sampling its queue, including asynchronous delivery.
      await vi.advanceTimersByTimeAsync(10);
      expect(offered).toEqual([{ kinds: ["model.requested", "memory.recalled"], final: false }]);
      expect(sink.stats().queued).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      // The idle sweep sent the recall, held the request, and the timer offered it again on its own.
      expect(offered[0]).toEqual({ kinds: ["model.requested", "memory.recalled"], final: false });
      expect(offered.slice(1).every((entry) => entry.kinds.join() === "model.requested" && !entry.final)).toBe(true);
      expect(offered.length).toBeGreaterThan(1);
      expect(sink.stats().queued).toBe(1);
      sink.record(event({ kind: "model.responded", data: { turn: 1 } }));
      await sink.flush();
      expect(offered.at(-1)).toEqual({ kinds: ["model.requested", "model.responded"], final: true });
      expect(sink.stats().queued).toBe(0);
      expect(calls.map((call) => JSON.parse(call.body))).toEqual([{ sent: 1 }, { sent: 2 }]);
    } finally {
      sink.close();
      vi.useRealTimers();
    }
  });

  it("keeps held events inside the queue bound: past maxQueue the oldest trace is evicted and counted", async () => {
    const { fetch } = scriptedFetch([200]);
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318/tracer/v1/traces",
      fetch,
      maxQueue: 2,
      encodeTrace: (events, { final }) => ({ requests: [], hold: final ? [] : events.filter((item) => item.kind !== "run.finished") })
    });
    sink.record(event({ traceId: "old", runId: "r-old", kind: "model.requested", data: { turn: 1 } }));
    sink.record(event({ traceId: "old", runId: "r-old2", kind: "run.finished" })); // delivers "old", which holds 1 event
    await nextTurn(); // the delivery encodes on the next turn of the event loop
    sink.record(event({ traceId: "new", kind: "model.requested", data: { turn: 1 } }));
    sink.record(event({ traceId: "new", kind: "model.requested", data: { turn: 2 } }));
    expect(sink.stats().queued).toBe(2);
    expect(sink.stats().dropped.queue_full).toBe(1);
    sink.close();
  });
});

describe("retry policy", () => {
  it("backs off exponentially between attempts on a transient failure, then delivers", async () => {
    const { fetch, calls } = scriptedFetch([503, "throw", 200]);
    const slept: number[] = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch,
      retry: { maxAttempts: 3, backoffMs: 100, retryOn: "transient" },
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(calls).toHaveLength(3);
    expect(slept).toEqual([100, 200]);
    expect(sink.stats().exported).toBeGreaterThan(0);
    expect(sink.stats().failedPosts).toBe(2);
    sink.close();
  });

  it("does not retry a 4xx that retrying cannot fix, and counts the drop", async () => {
    const { fetch, calls } = scriptedFetch([401]);
    const slept: number[] = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch,
      retry: { maxAttempts: 3, backoffMs: 100, retryOn: "transient" },
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
    expect(sink.stats().dropped.post_failed).toBeGreaterThan(0);
    sink.close();
  });

  it("retries 429 as transient", async () => {
    const { fetch, calls } = scriptedFetch([429, 200]);
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch,
      retry: { maxAttempts: 3, backoffMs: 0, retryOn: "transient" }
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(calls).toHaveLength(2);
    sink.close();
  });

  it("caps the backoff so an exit flush stays short", async () => {
    const { fetch } = scriptedFetch([503]);
    const slept: number[] = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch,
      retry: { maxAttempts: 5, backoffMs: 300, maxBackoffMs: 500, retryOn: "transient" },
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(slept).toEqual([300, 500, 500, 500]);
    sink.close();
  });

  it("gives every POST a deadline when requestTimeoutMs is set", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", fetch, requestTimeoutMs: 1_000 });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    sink.close();
  });

  it("gives every POST the default deadline when requestTimeoutMs is not set", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", fetch });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    sink.close();
  });
});

describe("a closed sink, and the events a sink drops", () => {
  it("takes no events after close(): each is dropped, counted as closed, and never posted", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", fetch });
    sink.close();
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "run.finished", data: {} }));
    await sink.flush();
    await nextTurn();
    expect(calls).toHaveLength(0);
    expect(sink.stats()).toMatchObject({ recorded: 0, queued: 0, dropped: { closed: 2 } });
  });

  it("drops what is still buffered at close(), counts it, and hands it to onDrop", async () => {
    const { fetch, calls } = scriptedFetch([200]);
    const dropped: Array<{ kinds: string[]; reason: string }> = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch,
      onDrop: (events, reason) => dropped.push({ kinds: events.map((item) => item.kind), reason })
    });
    sink.record(event({ kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ kind: "model.requested", data: { turn: 1 } }));
    sink.close();
    await sink.flush();
    expect(calls).toHaveLength(0);
    expect(sink.stats()).toMatchObject({ queued: 0, dropped: { closed: 2 } });
    expect(dropped).toEqual([{ kinds: ["run.started", "model.requested"], reason: "closed" }]);
  });

  it("hands a trace evicted by maxQueue to onDrop, and survives an onDrop that throws", () => {
    const dropped: Array<{ traceIds: string[]; reason: string }> = [];
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      fetch: scriptedFetch([200]).fetch,
      maxQueue: 2,
      onDrop: (events, reason) => {
        dropped.push({ traceIds: events.map((item) => item.traceId), reason });
        throw new Error("a consumer bug");
      }
    });
    sink.record(event({ traceId: "old", kind: "model.requested", data: { turn: 1 } }));
    sink.record(event({ traceId: "new", kind: "model.requested", data: { turn: 1 } }));
    expect(() => sink.record(event({ traceId: "new", kind: "model.requested", data: { turn: 2 } }))).not.toThrow();
    expect(dropped).toEqual([{ traceIds: ["old"], reason: "queue_full" }]);
    expect(sink.stats().dropped.queue_full).toBe(1);
    sink.close();
  });
});
