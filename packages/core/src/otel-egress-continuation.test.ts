/**
 * A trace sent before its run ended (idle, or at maxTraceAgeMs) is finished by a continuation batch:
 * the late batch carries the same trace id, root span id and parent links, re-sends the run's root
 * span with its end, re-sends a call left open with its real end, and marks what it re-sends with
 * `omega.trace.continuation: true`. The age limit is configurable through OMEGA_OTEL_MAX_TRACE_AGE_MS.
 * What the sink keeps for that is bounded: a slim copy of each start, at most `maxQueue` of them, none
 * older than four times the age limit, and nothing after `close()`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST, OtelEgressSink, resolveOtelEgressFromEnv } from "./otel-egress.js";
import { resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import type { OtlpSpan } from "./otel-export.js";
import type { TraceEvent } from "./types.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const TRACE_A = "1a2b3c4d5e6f708192a3b4c5d6e7f801";
const TRACE_B = "2b3c4d5e6f708192a3b4c5d6e7f80112";
const TRACE_C = "3c4d5e6f708192a3b4c5d6e7f8011223";
const PARENT = "b7ad6b7169203331";
const START = Date.UTC(2026, 8, 2);

let clock = 0;
let seq = 0;
let bodies: string[] = [];
let fetch: typeof globalThis.fetch;

function okFetch(): void {
  bodies = [];
  fetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(String(init?.body ?? ""));
    return { ok: true, status: 200 } as Response;
  }) as unknown as typeof globalThis.fetch;
}

function event(kind: TraceEvent["kind"], data: TraceEvent["data"] = {}, runId = "run-long", traceId = TRACE): TraceEvent {
  seq += 1;
  return {
    id: `evt_cont_${String(seq)}`, traceId, runId, kind, data,
    timestamp: new Date(START + clock).toISOString()
  } as TraceEvent;
}

async function tick(): Promise<void> {
  clock += 11;
  await vi.advanceTimersByTimeAsync(10);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function spansOf(index: number): OtlpSpan[] {
  const body = bodies[index];
  if (body === undefined) return [];
  return JSON.parse(body).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[];
}

function rootOf(index: number): OtlpSpan | undefined {
  return spansOf(index).find((span) => span.name.startsWith("invoke_agent"));
}

function attribute(span: OtlpSpan | undefined, key: string): unknown {
  const found = span?.attributes.find((entry) => entry.key === key);
  return found === undefined ? undefined : Object.values(found.value)[0];
}

function rootsOf(index: number): OtlpSpan[] {
  return spansOf(index).filter((span) => span.name.startsWith("invoke_agent"));
}

function sink(options: Partial<ConstructorParameters<typeof OtelEgressSink>[0]> = {}): OtelEgressSink {
  return new OtelEgressSink({
    flushOnExit: false, endpoint: "http://127.0.0.1:4318", flushIntervalMs: 10, maxTraceAgeMs: 1_000,
    fetch, now: () => clock, ...options
  });
}

describe("a trace sent before its run ended is finished by a continuation batch", () => {
  let egress: OtelEgressSink;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    clock = 0;
    okFetch();
  });

  afterEach(() => {
    egress?.close();
    vi.useRealTimers();
  });

  it("re-sends the idle-swept root, finished, in the batch that carries the run's end", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a", sessionId: "s1" }));
    egress.record(event("memory.recalled", { resultCount: 1 }));
    await tick();
    expect(bodies).toHaveLength(1);
    const first = rootOf(0)!;
    expect(attribute(first, "omega.trace.partial")).toBe(true);
    expect(attribute(first, "omega.trace.continuation")).toBeUndefined();

    // A flush while the run is still going sends the new events, not a second unfinished root.
    clock = 400;
    egress.record(event("memory.recalled", { resultCount: 2 }));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    expect(rootOf(1)).toBeUndefined();

    clock = 5_000;
    egress.record(event("memory.recalled", { resultCount: 3 }));
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(3);
    const root = rootOf(2)!;
    expect(root).toBeDefined();
    expect(root.traceId).toBe(first.traceId);
    expect(root.spanId).toBe(first.spanId);
    expect(root.parentSpanId).toBeUndefined();
    expect(root.startTimeUnixNano).toBe(first.startTimeUnixNano);
    expect(root.endTimeUnixNano).toBe((BigInt(START + 5_000) * 1_000_000n).toString());
    expect(root.status.code).toBe(1);
    expect(attribute(root, "omega.trace.partial")).toBeUndefined();
    expect(attribute(root, "omega.trace.continuation")).toBe(true);
    expect(attribute(root, "session.id")).toBe("s1");
    // The start went out with the first batch; the continuation's timeline holds only the late events.
    expect(root.events?.map((entry) => entry.name)).toEqual(["omega.memory.recalled", "omega.run.finished"]);
    const late = spansOf(2).filter((span) => span.name !== root.name);
    expect(late.length).toBeGreaterThan(0);
    expect(late.every((span) => span.parentSpanId === root.spanId && span.traceId === root.traceId)).toBe(true);
    expect(egress.stats().queued).toBe(0);
  });

  it("re-sends a model call left open at the age limit with its real end", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("model.requested", { turn: 1, model: "m" }));
    clock = 1_000;
    await tick();
    expect(bodies).toHaveLength(1);
    const early = spansOf(0).find((span) => span.name === "chat m")!;
    expect(early.endTimeUnixNano).toBe(early.startTimeUnixNano);
    expect(attribute(rootOf(0), "omega.trace.partial")).toBe(true);

    clock = 1_500;
    egress.record(event("model.responded", { turn: 1 }));
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    const call = spansOf(1).find((span) => span.name === "chat m")!;
    expect(call).toBeDefined();
    expect(call.spanId).toBe(early.spanId);
    expect(call.parentSpanId).toBe(early.parentSpanId);
    expect(call.status.code).toBe(1);
    expect(BigInt(call.endTimeUnixNano) - BigInt(call.startTimeUnixNano)).toBe(1_500_000_000n);
    expect(attribute(call, "omega.trace.continuation")).toBe(true);
    const root = rootOf(1)!;
    expect(root.spanId).toBe(rootOf(0)!.spanId);
    expect(root.status.code).toBe(1);
    expect(attribute(root, "omega.trace.continuation")).toBe(true);
    expect(root.events?.map((entry) => entry.name)).toEqual(["omega.model.responded", "omega.run.finished"]);
  });

  it("keeps the caller's trace id and remote parent on the continuation root", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a", traceParent: { traceId: TRACE, spanId: PARENT, sampled: true } }));
    egress.record(event("memory.recalled", { resultCount: 1 }));
    clock = 1_000;
    await tick();
    expect(bodies).toHaveLength(1);
    const first = rootOf(0)!;
    expect(first.traceId).toBe(TRACE);
    expect(first.parentSpanId).toBe(PARENT);

    clock = 2_000;
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    const root = rootOf(1)!;
    expect(root).toBeDefined();
    expect(root.traceId).toBe(TRACE);
    expect(root.spanId).toBe(first.spanId);
    expect(root.parentSpanId).toBe(PARENT);
    expect(attribute(root, "omega.trace.continuation")).toBe(true);
  });

  it("an allowlist without the marker or session.id withholds them on the continuation root", async () => {
    const narrowed = new Set([...OTEL_SPAN_ATTRIBUTE_ALLOWLIST].filter((key) =>
      key !== "omega.trace.continuation" && key !== "session.id"));
    egress = sink({ attributeAllowlist: narrowed });
    egress.record(event("run.started", { agentId: "a", sessionId: "s-private" }));
    await tick();
    expect(bodies).toHaveLength(1);
    clock = 2_000;
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    const root = rootOf(1)!;
    expect(root).toBeDefined();
    expect(root.status.code).toBe(1);
    expect(attribute(root, "omega.trace.continuation")).toBeUndefined();
    expect(attribute(root, "session.id")).toBeUndefined();
    expect(attribute(root, "gen_ai.conversation.id")).toBeUndefined();
    expect(bodies[1]).not.toContain("s-private");
  });

  it("the default allowlist carries omega.trace.continuation beside omega.trace.partial", () => {
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has("omega.trace.partial")).toBe(true);
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has("omega.trace.continuation")).toBe(true);
  });
});

describe("a trace sent whole, or by flush() after its run ended, gets no continuation", () => {
  let egress: OtelEgressSink;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    clock = 0;
    okFetch();
  });

  afterEach(() => {
    egress?.close();
    vi.useRealTimers();
  });

  it("a run that starts and ends in one batch is sent once, finished, with no continuation", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("memory.recalled", { resultCount: 1 }));
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(1);
    const root = rootOf(0)!;
    expect(root).toBeDefined();
    expect(root.status.code).toBe(1);
    expect(attribute(root, "omega.trace.partial")).toBeUndefined();
    expect(bodies[0]).not.toContain("omega.trace.continuation");
  });

  it("a run whose end went out in a flush() batch is not re-sent; the run still going there is, at its end", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a" }, "run-a"));
    egress.record(event("run.started", { agentId: "b" }, "run-b"));
    egress.record(event("model.requested", { turn: 1, model: "m" }, "run-b"));
    egress.record(event("memory.recalled", { resultCount: 1 }, "run-a"));
    // run-b's open call holds the trace past run-a's end, so flush() sends run-a's end.
    egress.record(event("run.finished", {}, "run-a"));
    await egress.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("omega.trace.continuation");
    const first = rootsOf(0);
    expect(first.map((span) => span.name).sort()).toEqual(["invoke_agent a", "invoke_agent b"]);
    expect(attribute(first.find((span) => span.name === "invoke_agent a"), "omega.trace.partial")).toBeUndefined();
    expect(attribute(first.find((span) => span.name === "invoke_agent b"), "omega.trace.partial")).toBe(true);

    clock = 500;
    egress.record(event("model.responded", { turn: 1 }, "run-b"));
    egress.record(event("run.finished", {}, "run-b"));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    const late = rootsOf(1);
    expect(late.map((span) => span.name)).toEqual(["invoke_agent b"]);
    expect(attribute(late[0], "omega.trace.continuation")).toBe(true);
  });
});

describe("what the sink keeps to finish a trace later is bounded", () => {
  let egress: OtelEgressSink;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    clock = 0;
    okFetch();
  });

  afterEach(() => {
    egress?.close();
    vi.useRealTimers();
  });

  it("keeps at most maxQueue starts: the oldest swept trace's late batch has no root, a newer one's has", async () => {
    egress = sink({ maxQueue: 2 });
    for (const [index, traceId] of [TRACE_A, TRACE_B, TRACE_C].entries()) {
      egress.record(event("run.started", { agentId: `agent-${String(index)}` }, `run-${String(index)}`, traceId));
      await tick();
    }
    expect(bodies).toHaveLength(3);
    expect(rootsOf(2).map((span) => attribute(span, "omega.trace.partial"))).toEqual([true]);

    clock = 500;
    egress.record(event("memory.recalled", { resultCount: 1 }, "run-0", TRACE_A));
    egress.record(event("run.finished", {}, "run-0", TRACE_A));
    await egress.flush();
    expect(bodies).toHaveLength(4);
    expect(spansOf(3).length).toBeGreaterThan(0);
    expect(rootOf(3)).toBeUndefined();

    egress.record(event("memory.recalled", { resultCount: 1 }, "run-2", TRACE_C));
    egress.record(event("run.finished", {}, "run-2", TRACE_C));
    await egress.flush();
    expect(bodies).toHaveLength(5);
    const root = rootOf(4)!;
    expect(root).toBeDefined();
    expect(root.name).toBe("invoke_agent agent-2");
    expect(root.status.code).toBe(1);
    expect(attribute(root, "omega.trace.continuation")).toBe(true);
  });

  it("close() forgets the starts it kept", async () => {
    const { retainedContinuationEvents } = await import("./otel-egress-continuation.js");
    egress = sink();
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("model.requested", { turn: 1, model: "m" }));
    clock = 1_000;
    await tick();
    expect(bodies).toHaveLength(1);
    expect(retainedContinuationEvents(egress).map((kept) => kept.kind).sort()).toEqual(["model.requested", "run.started"]);
    egress.close();
    expect(retainedContinuationEvents(egress)).toEqual([]);
  });

  it("keeps a slim copy of each start: the fields its span reads, no prompt or other data", async () => {
    egress = sink();
    const started = event("run.started", { agentId: "a", sessionId: "s1", instructions: "SECRET-INSTRUCTIONS", input: "SECRET-INPUT" });
    const requested = event("model.requested", { turn: 1, model: "m", temperature: 0.5, prompt: "SECRET-PROMPT" });
    egress.record(started);
    egress.record(requested);
    clock = 1_000;
    await tick();
    expect(bodies).toHaveLength(1);
    const early = spansOf(0).find((span) => span.name === "chat m")!;
    const first = rootOf(0)!;

    clock = 1_500;
    egress.record(event("model.responded", { turn: 1 }));
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    const root = rootOf(1)!;
    const call = spansOf(1).find((span) => span.name === "chat m")!;
    expect(attribute(root, "omega.trace.continuation")).toBe(true);
    expect(attribute(call, "omega.trace.continuation")).toBe(true);
    // The re-sent spans carry what the first copies carried.
    expect(attribute(root, "session.id")).toBe("s1");
    for (const key of ["gen_ai.agent.id", "session.id", "gen_ai.conversation.id"]) {
      expect(attribute(root, key)).toEqual(attribute(first, key));
    }
    expect(attribute(call, "gen_ai.request.model")).toBe("m");
    for (const key of ["gen_ai.request.model", "gen_ai.request.temperature", "omega.turn"]) {
      expect(attribute(call, key)).toEqual(attribute(early, key));
    }
    expect(bodies[1]).not.toContain("SECRET");

    // What was kept between the two batches held none of the other fields.
    egress.record(event("run.started", { agentId: "a", instructions: "SECRET-AGAIN" }, "run-next"));
    egress.record(event("tool.started", { name: "search", callId: "c1", query: "SECRET-QUERY" }, "run-next"));
    clock = 3_000;
    await tick();
    expect(bodies).toHaveLength(3);
    const { retainedContinuationEvents } = await import("./otel-egress-continuation.js");
    const kept = retainedContinuationEvents(egress);
    const keptStart = kept.find((entry) => entry.kind === "run.started")!;
    expect(keptStart).toBeDefined();
    expect(keptStart.data).toEqual({ agentId: "a" });
    expect(kept.find((entry) => entry.kind === "tool.started")?.data).toEqual({ name: "search", callId: "c1" });
    expect(JSON.stringify(kept)).not.toContain("SECRET");
  });

  it("forgets a kept start older than four times maxTraceAgeMs", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("memory.recalled", { resultCount: 1 }));
    await tick();
    expect(bodies).toHaveLength(1);

    // Another trace's batch, 4989 ms after the start was kept (limit 4 x 1000), drops it.
    clock = 5_000;
    egress.record(event("run.started", { agentId: "other" }, "run-other", TRACE_B));
    egress.record(event("run.finished", {}, "run-other", TRACE_B));
    await egress.flush();
    expect(bodies).toHaveLength(2);

    egress.record(event("memory.recalled", { resultCount: 2 }));
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(3);
    expect(spansOf(2).length).toBeGreaterThan(0);
    expect(rootOf(2)).toBeUndefined();
    const { retainedContinuationEvents } = await import("./otel-egress-continuation.js");
    expect(retainedContinuationEvents(egress)).toEqual([]);
  });

  it("a re-sent root's timeline drops only the carried copy when a new event shares its name and time", async () => {
    egress = sink();
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("model.requested", { turn: 1, model: "m" }));
    clock = 1_000;
    await tick();
    expect(bodies).toHaveLength(1);

    clock = 1_500;
    egress.record(event("model.responded", { turn: 1 }));
    // A second request stamped with the same millisecond as the carried first one.
    clock = 0;
    egress.record(event("model.requested", { turn: 2, model: "m" }));
    clock = 1_600;
    egress.record(event("run.finished", {}));
    await egress.flush();
    expect(bodies).toHaveLength(2);
    const root = rootOf(1)!;
    expect(attribute(root, "omega.trace.continuation")).toBe(true);
    expect(root.events?.map((entry) => entry.name)).toEqual(["omega.model.requested", "omega.model.responded", "omega.run.finished"]);
    expect(spansOf(1).filter((span) => span.name === "chat m")).toHaveLength(2);
  });
});

describe("OMEGA_OTEL_MAX_TRACE_AGE_MS sets the age limit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    clock = 0;
    okFetch();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a trace with an open call once it is older than the configured limit", async () => {
    const egress = resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OMEGA_OTEL_FLUSH_MS: "10", OMEGA_OTEL_MAX_TRACE_AGE_MS: "1000" },
      { fetch, now: () => clock, flushOnExit: false }
    )!;
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("model.requested", { turn: 1, model: "m" }));
    clock = 1_000;
    await tick();
    expect(bodies).toHaveLength(1);
    egress.close();
  });

  it("falls back to five minutes for a value that does not parse", async () => {
    const egress = resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OMEGA_OTEL_FLUSH_MS: "10", OMEGA_OTEL_MAX_TRACE_AGE_MS: "soon" },
      { fetch, now: () => clock, flushOnExit: false }
    )!;
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("model.requested", { turn: 1, model: "m" }));
    clock = 299_000;
    await tick();
    expect(bodies).toHaveLength(0);
    clock = 300_000;
    await tick();
    expect(bodies).toHaveLength(1);
    egress.close();
  });

  it.each(["0", "300s", "1e5"])("falls back to five minutes for OMEGA_OTEL_MAX_TRACE_AGE_MS=%s", async (value) => {
    const egress = resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OMEGA_OTEL_FLUSH_MS: "10", OMEGA_OTEL_MAX_TRACE_AGE_MS: value },
      { fetch, now: () => clock, flushOnExit: false }
    )!;
    egress.record(event("run.started", { agentId: "a" }));
    egress.record(event("model.requested", { turn: 1, model: "m" }));
    clock = 299_000;
    await tick();
    expect(bodies).toHaveLength(0);
    clock = 300_000;
    await tick();
    expect(bodies).toHaveLength(1);
    egress.close();
  });

  it("keeps sinks built with different age limits apart", () => {
    const short = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://age:4318", OMEGA_OTEL_MAX_TRACE_AGE_MS: "1000" });
    const long = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://age:4318", OMEGA_OTEL_MAX_TRACE_AGE_MS: "600000" });
    expect(short.egress).toBeDefined();
    expect(short.egress).not.toBe(long.egress);
    short.egress?.close();
    long.egress?.close();
  });
});
