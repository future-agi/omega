/** W4-A09-4: independent destinations must receive the same captured run content. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { attachFutureAgiTracing, closeFutureAgiTracing, FutureAgiTraceSink } from "./futureagi-tracing.js";
import type { OtlpTraceExportRequest } from "./otel-egress.js";
import type { OtlpKeyValue } from "./otel-export.js";
import { traceEventDetail, traceEventDetailWanted, withTraceEventDetail, type TraceEventDetail } from "./trace-detail.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

const INPUT = "Where is order A-1042?";
const OUTPUT = "Order A-1042 has shipped.";
const ENDPOINT = "https://explicit.trace.test/v1/traces";
const SYNTHETIC_KEYS = { apiKey: "fixture-api-only", secretKey: "fixture-secret-only" } as const;

afterEach(async () => {
  await closeFutureAgiTracing();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function oneRun(traceId = "trace-support"): TraceEvent[] {
  let seq = 0;
  function event(kind: TraceEventKind, data: JsonObject, detail: TraceEventDetail): TraceEvent {
    seq += 1;
    return withTraceEventDetail({
      id: `${traceId}-${String(seq)}`,
      traceId,
      runId: "run-support",
      kind,
      timestamp: new Date(Date.UTC(2026, 10, 9, 0, 0, seq)).toISOString(),
      data
    }, () => detail);
  }
  return [
    event("run.started", { agentId: "support", sessionId: "session-support" }, { agentName: "Support Agent", input: INPUT }),
    event("model.requested", { model: "fixture:model", providerId: "fixture:model", turn: 1 }, {
      messages: [{ role: "user", content: INPUT }]
    }),
    event("model.responded", { turn: 1, hasToolCalls: true }, {
      response: { content: "", toolCalls: [{ id: "call-order", name: "lookup_order", arguments: { orderId: "A-1042" } }] }
    }),
    event("tool.started", { name: "lookup_order", callId: "call-order" }, { arguments: { orderId: "A-1042" } }),
    event("tool.finished", { name: "lookup_order", callId: "call-order", ok: true }, { result: { status: "shipped" } }),
    event("model.requested", { model: "fixture:model", providerId: "fixture:model", turn: 2 }, {
      messages: [{ role: "user", content: INPUT }]
    }),
    event("model.responded", { turn: 2, hasToolCalls: false }, { response: { content: OUTPUT } }),
    event("run.finished", { toolResults: 1 }, { output: OUTPUT })
  ];
}

function recordingFetch(wait?: Promise<void>): { fetch: typeof fetch; posts: string[] } {
  const posts: string[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    posts.push(String(init?.body ?? ""));
    await wait;
    return new Response("{}", { status: 200 });
  };
  return { fetch: fetchImpl, posts };
}

function attrs(entries: readonly OtlpKeyValue[]): Record<string, unknown> {
  return Object.fromEntries(entries.map(({ key, value }) => [key, "stringValue" in value ? value.stringValue : value]));
}

function expectCompleteExport(posts: readonly string[], count = 1): void {
  expect(posts).toHaveLength(count);
  for (const body of posts) {
    const request = JSON.parse(body) as OtlpTraceExportRequest;
    expect(request.resourceSpans).toHaveLength(1);
    const resource = request.resourceSpans[0]!;
    expect(attrs(resource.resource.attributes)).toMatchObject({ project_name: "Support Agent", "service.name": "Support Agent" });
    const spans = resource.scopeSpans.flatMap((scope) => scope.spans).map((span) => attrs(span.attributes));
    expect(spans.map((span) => span["fi.span.kind"])).toEqual(["AGENT", "LLM", "TOOL", "LLM"]);
    expect(spans[0]).toMatchObject({ "gen_ai.agent.name": "Support Agent", "input.value": INPUT, "output.value": OUTPUT });
    expect(spans[1]).toMatchObject({ "llm.input_messages.0.message.content": INPUT });
    expect(JSON.parse(String(spans[2]!["input.value"]))).toEqual({ orderId: "A-1042" });
    expect(JSON.parse(String(spans[2]!["output.value"]))).toEqual({ status: "shipped" });
    expect(spans[3]).toMatchObject({ "llm.input_messages.0.message.content": INPUT, "output.value": OUTPUT });
  }
}

describe("W4-A09-4: shared trace detail survives independent exporters", () => {
  it("sends prompts, replies, tool content and the same project to two sequential exporters", async () => {
    const a = recordingFetch();
    const b = recordingFetch();
    const first = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: a.fetch });
    const second = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: b.fetch });
    try {
      const local = new InMemoryTraceSink();
      for (const event of oneRun()) local.record(event);
      const events = await local.list("trace-support");
      const before = JSON.stringify(events);
      await first.export(events);
      first.close();
      await second.export(events);
      expectCompleteExport(a.posts);
      expectCompleteExport(b.posts);
      expect(JSON.stringify(events)).toBe(before);
      expect(before).not.toContain(INPUT);
      expect(before).not.toContain(OUTPUT);
    } finally {
      first.close();
      second.close();
    }
  });

  it("keeps the second destination complete while the first POST is still pending", async () => {
    let resume = (): void => undefined;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const a = recordingFetch(gate);
    const b = recordingFetch();
    const first = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: a.fetch });
    const second = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: b.fetch });
    const events = oneRun();
    const pending = first.export(events);
    try {
      // fetch records the first body before awaiting the manually controlled gate.
      expect(a.posts).toHaveLength(1);
      await second.export(events);
      expectCompleteExport(b.posts);
    } finally {
      resume();
      await pending;
      first.close();
      second.close();
    }
  });

  it("does not count repeated exports as releases belonging to other destinations", async () => {
    const a = recordingFetch();
    const b = recordingFetch();
    const c = recordingFetch();
    const first = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: a.fetch });
    const second = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: b.fetch });
    const third = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: c.fetch });
    try {
      const events = oneRun();
      await first.export(events);
      await first.export(events);
      first.close();
      await second.export(events);
      second.close();
      await third.export(events);
      expectCompleteExport(a.posts, 2);
      expectCompleteExport(b.posts);
      expectCompleteExport(c.posts);
    } finally {
      first.close();
      second.close();
      third.close();
    }
  });

  it("keeps already shared content when both exporters close before sending", async () => {
    const a = recordingFetch();
    const b = recordingFetch();
    const first = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: a.fetch });
    const second = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: b.fetch });
    try {
      const events = oneRun();
      first.close();
      second.close();
      expect(traceEventDetailWanted()).toBe(false);
      await first.export(events);
      await second.export(events);
      expectCompleteExport(a.posts);
      expectCompleteExport(b.posts);
    } finally {
      first.close();
      second.close();
    }
  });

  it("shares existing details with a destination registered before the first release", async () => {
    const a = recordingFetch();
    const b = recordingFetch();
    const first = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: a.fetch });
    try {
      const events = oneRun();
      const second = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: b.fetch });
      try {
        await first.export(events);
        first.close();
        await second.export(events);
        expectCompleteExport(a.posts);
        expectCompleteExport(b.posts);
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it("does not let a structure-only destination erase another destination's content", async () => {
    const a = recordingFetch();
    const b = recordingFetch();
    const first = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, fetch: a.fetch, captureContent: false });
    const second = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, fetch: b.fetch, captureContent: true });
    try {
      const events = oneRun();
      await first.export(events);
      await second.export(events);
      expect(a.posts).toHaveLength(1);
      expect(a.posts[0]).not.toContain(INPUT);
      expect(a.posts[0]).not.toContain(OUTPUT);
      expect(a.posts[0]).not.toContain('"input.value"');
      expect(a.posts[0]).not.toContain('"output.value"');
      expectCompleteExport(b.posts);
    } finally {
      first.close();
      second.close();
    }
  });

  it.each(["automatic-first", "explicit-first"] as const)("preserves both destinations with automatic tracing: %s", async (order) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const automatic = recordingFetch();
    const explicit = recordingFetch();
    vi.spyOn(globalThis, "fetch").mockImplementation(automatic.fetch);
    const exporter = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: explicit.fetch });
    const local = new InMemoryTraceSink();
    const attached = attachFutureAgiTracing(local, {
      FI_API_KEY: SYNTHETIC_KEYS.apiKey,
      FI_SECRET_KEY: SYNTHETIC_KEYS.secretKey,
      FI_BASE_URL: "https://automatic.trace.test",
      OMEGA_FI_TRACING: "on",
      OMEGA_FI_CAPTURE_CONTENT: "on"
    });
    try {
      const events = oneRun();
      if (order === "explicit-first") {
        await exporter.export(events);
        exporter.close();
      }
      for (const event of events) await attached.record(event);
      await closeFutureAgiTracing();
      if (order === "automatic-first") await exporter.export(await local.list("trace-support"));
      expectCompleteExport(automatic.posts);
      expectCompleteExport(explicit.posts);
    } finally {
      exporter.close();
      await closeFutureAgiTracing();
    }
  });

  it.each(["queue-full", "close"] as const)("keeps explicit content when the automatic sink drops an event: %s", async (reason) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const automatic = recordingFetch();
    const explicit = recordingFetch();
    const exporter = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: explicit.fetch });
    const sink = new FutureAgiTraceSink({ ...SYNTHETIC_KEYS, captureContent: true, fetch: automatic.fetch, flushOnExit: false, maxQueue: 1 });
    try {
      const events = oneRun();
      sink.record(events[0]!);
      if (reason === "queue-full") {
        sink.record(oneRun("trace-other")[0]!);
        expect(sink.stats().dropped.queue_full).toBe(1);
      }
      sink.close();
      expect(sink.stats().dropped.closed).toBe(1);
      await exporter.export(events);
      expect(automatic.posts).toHaveLength(0);
      expectCompleteExport(explicit.posts);
    } finally {
      sink.close();
      exporter.close();
    }
  });

  it("still releases exclusively consumed details without putting them on trace events", async () => {
    const destination = recordingFetch();
    const exporter = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: destination.fetch });
    try {
      const events = oneRun();
      const before = JSON.stringify(events);
      expect(traceEventDetail(events[0]!)).toBeDefined();
      await exporter.export(events);
      expectCompleteExport(destination.posts);
      for (const event of events) expect(traceEventDetail(event)).toBeUndefined();
      expect(JSON.stringify(events)).toBe(before);
    } finally {
      exporter.close();
      exporter.close();
    }
    expect(traceEventDetailWanted()).toBe(false);
  });

  it("does not call the detail builder when no exporter is registered", () => {
    expect(traceEventDetailWanted()).toBe(false);
    const event = oneRun()[0]!;
    const build = vi.fn(() => ({ input: INPUT }));
    expect(withTraceEventDetail(event, build)).toBe(event);
    expect(build).not.toHaveBeenCalled();
    expect(traceEventDetail(event)).toBeUndefined();
  });
});
