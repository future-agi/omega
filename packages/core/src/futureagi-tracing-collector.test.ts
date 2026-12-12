/**
 * TRACE-FI against a scripted stand-in collector over REAL HTTP (127.0.0.1) and the real `fetch`.
 *
 * The collector answers per a script (503s, 429, 401, a hang, a refused port), so the retry policy, the
 * timeout, the queue bound, trace isolation under concurrent runs and recovery are measured on the wire,
 * not on an injected fetch. The live Future AGI exporter itself stays key-pending.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import { withTraceEventDetail } from "./trace-detail.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

type Step = number | "hang";
interface Collector { readonly url: string; readonly bodies: string[]; readonly headers: Array<Record<string, string | string[] | undefined>>; close(): Promise<void> }

async function collector(script: readonly Step[] = [], rest: number = 200): Promise<Collector> {
  const bodies: string[] = [];
  const headers: Collector["headers"] = [];
  const sockets = new Set<import("node:net").Socket>();
  let n = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
    req.on("end", () => {
      bodies.push(body);
      headers.push(req.headers);
      const step = script[n] ?? rest;
      n += 1;
      if (step === "hang") { return; }
      res.writeHead(step, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/tracer/v1/traces`, bodies, headers,
    close: () => new Promise<void>((r) => { for (const s of sockets) { s.destroy(); } server.close(() => r()); })
  };
}

let seq = 0;
function ev(kind: TraceEventKind, data: JsonObject, traceId: string, runId = traceId): TraceEvent {
  seq += 1;
  return { id: `evt_c${String(seq)}`, traceId, runId, kind, timestamp: new Date(Date.UTC(2026, 9, 2, 0, 0, seq % 60)).toISOString(), data };
}
const run = (sink: FutureAgiTraceSink, traceId: string, extra = 0) => {
  sink.record(ev("run.started", { agentId: "support" }, traceId));
  for (let i = 0; i < extra; i += 1) {
    const turn = i + 1;
    sink.record(withTraceEventDetail(ev("model.requested", { model: "openai:gpt-4o", providerId: "openai", turn }, traceId), () => ({ messages: [{ role: "user", content: `question ${String(turn)} ${"x".repeat(200)}` }] })));
    sink.record(withTraceEventDetail(ev("model.responded", { model: "openai:gpt-4o", providerId: "openai", turn, usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }, traceId), () => ({ response: { content: `answer ${String(turn)}` } })));
  }
  sink.record(ev("run.finished", {}, traceId));
};
const traceIdsOf = (body: string): string[] => {
  const parsed = JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string }> }> }> };
  return [...new Set(parsed.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans.map((sp) => sp.traceId))))];
};
const spanCount = (body: string): number => (JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> }).resourceSpans.reduce((n, r) => n + r.scopeSpans.reduce((m, s) => m + s.spans.length, 0), 0);

const opened: Collector[] = [];
const sinks: FutureAgiTraceSink[] = [];
afterEach(async () => { for (const s of sinks.splice(0)) { s.close(); } for (const c of opened.splice(0)) { await c.close(); } });
const open = async (script?: readonly Step[], rest?: number) => { const c = await collector(script, rest); opened.push(c); return c; };
const sinkFor = (url: string, extra: Partial<ConstructorParameters<typeof FutureAgiTraceSink>[0]> = {}) => {
  const s = new FutureAgiTraceSink({ apiKey: "ak-test-1", secretKey: "sk-test-2", url, flushOnExit: false, sleep: async () => undefined, ...extra });
  sinks.push(s);
  return s;
};

describe("Future AGI trace sink against a scripted collector", () => {
  it("retries 503, 503 then succeeds: the same body three times, exported, nothing dropped", async () => {
    const c = await open([503, 503, 200]);
    const sink = sinkFor(c.url);
    run(sink, "tr-a");
    await sink.flush();
    expect(c.bodies).toHaveLength(3);
    expect(new Set(c.bodies).size).toBe(1);
    expect(sink.stats().dropped.post_failed).toBe(0);
    expect(sink.stats().exported).toBeGreaterThan(0);
  });

  it("retries a 429 and a 408 (transient) but never a 400 or 401 (a retry cannot fix them)", async () => {
    const transient = await open([429, 408, 200]);
    const a = sinkFor(transient.url);
    run(a, "tr-t");
    await a.flush();
    expect(transient.bodies).toHaveLength(3);
    for (const status of [400, 401, 403, 404]) {
      const c = await open([status], status);
      const s = sinkFor(c.url);
      run(s, `tr-${String(status)}`);
      await s.flush();
      expect(c.bodies, `status ${String(status)}`).toHaveLength(1);
      expect(s.stats().dropped.post_failed, `status ${String(status)}`).toBe(1);
    }
  });

  it("gives up after the attempt limit on a collector that always answers 500, and counts it once", async () => {
    const c = await open([], 500);
    const sink = sinkFor(c.url, { retry: { maxAttempts: 4, backoffMs: 0, retryOn: "transient" } });
    run(sink, "tr-500");
    await sink.flush();
    expect(c.bodies).toHaveLength(4);
    expect(sink.stats().failedPosts).toBe(4);
    expect(sink.stats().dropped.post_failed).toBe(1);
  });

  it("aborts a collector that accepts and never answers; flush() returns within a bounded time and the run is unharmed", async () => {
    const c = await open(["hang", "hang", "hang"]);
    const sink = sinkFor(c.url, { requestTimeoutMs: 120 });
    run(sink, "tr-hang");
    const started = Date.now();
    await sink.flush();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(c.bodies).toHaveLength(3);
    expect(sink.stats().dropped.post_failed).toBe(1);
  });

  it("recovers: a trace lost while the collector was refusing connections does not poison the next one", async () => {
    const down = await collector();
    const url = down.url;
    await down.close();
    const sink = sinkFor(url, { retry: { maxAttempts: 1, backoffMs: 0, retryOn: "transient" } });
    run(sink, "tr-lost");
    await sink.flush();
    expect(sink.stats().dropped.post_failed).toBe(1);
    // bring a collector up on a fresh port and point a fresh sink at it: the failed sink itself keeps working on the old URL
    const up = await open();
    const sink2 = sinkFor(up.url);
    run(sink2, "tr-ok");
    await sink2.flush();
    expect(up.bodies).toHaveLength(1);
    expect(traceIdsOf(up.bodies[0]!)).toHaveLength(1);
    // and the failed sink is still usable (does not throw, keeps counting)
    expect(() => run(sink, "tr-lost-2")).not.toThrow();
    await sink.flush();
    expect(sink.stats().dropped.post_failed).toBe(2);
  });

  it("sends both key headers on every attempt and the keys never appear in any body", async () => {
    const c = await open([500, 200]);
    const sink = sinkFor(c.url);
    run(sink, "tr-h");
    await sink.flush();
    expect(c.headers).toHaveLength(2);
    for (const h of c.headers) { expect(h["x-api-key"]).toBe("ak-test-1"); expect(h["x-secret-key"]).toBe("sk-test-2"); expect(h["content-type"]).toContain("application/json"); }
    for (const b of c.bodies) { expect(b).not.toContain("ak-test-1"); expect(b).not.toContain("sk-test-2"); }
  });

  it("keeps interleaved concurrent runs apart: every POST holds exactly one trace and each trace arrives once", async () => {
    const c = await open();
    const sink = sinkFor(c.url);
    const ids = Array.from({ length: 12 }, (_, i) => `tr-${String(i)}`);
    for (const id of ids) { sink.record(ev("run.started", { agentId: "support" }, id)); }
    for (const id of ids) { sink.record(ev("tool.requested", { toolName: "lookup", callId: "c" }, id)); sink.record(ev("tool.completed", { toolName: "lookup", callId: "c" }, id)); }
    for (const id of [...ids].reverse()) { sink.record(ev("run.finished", {}, id)); }
    await sink.flush();
    const seen = c.bodies.flatMap((b) => { const t = traceIdsOf(b); expect(t).toHaveLength(1); return t; });
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
  });

  it("splits a very long trace under maxBodyBytes: every POST is within the cap, no span is lost or sent twice", async () => {
    const c = await open();
    const sink = sinkFor(c.url, { maxBodyBytes: 6_000 });
    run(sink, "tr-big", 60);
    await sink.flush();
    expect(c.bodies.length).toBeGreaterThan(1);
    // a body is within the cap, unless it is one span that alone exceeds it (documented: sent on its own)
    for (const b of c.bodies) { expect(Buffer.byteLength(b) <= 6_000 || spanCount(b) === 1).toBe(true); }
    expect(c.bodies.filter((b) => spanCount(b) > 1).every((b) => Buffer.byteLength(b) <= 6_000)).toBe(true);
    const spanIds = c.bodies.flatMap((b) => (JSON.parse(b) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ spanId: string }> }> }> }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans.map((sp) => sp.spanId))));
    expect(new Set(spanIds).size).toBe(spanIds.length);
    expect(spanIds.length).toBeGreaterThanOrEqual(61);
  });

  it("bounds memory while the collector is stuck: the oldest trace goes whole, with its events counted", async () => {
    const c = await open(["hang", "hang", "hang", "hang", "hang", "hang"]);
    const sink = sinkFor(c.url, { maxQueue: 12, requestTimeoutMs: 60_000, flushIntervalMs: 60_000, retry: { maxAttempts: 1, backoffMs: 0, retryOn: "transient" } });
    for (let i = 0; i < 6; i += 1) { sink.record(ev("run.started", { agentId: "a" }, `q-${String(i)}`)); for (let j = 0; j < 3; j += 1) { sink.record(ev("tool.requested", { toolName: "t", callId: `c${String(j)}` }, `q-${String(i)}`)); } }
    const s = sink.stats();
    expect(s.queued).toBeLessThanOrEqual(12);
    expect(s.dropped.queue_full).toBeGreaterThan(0);
    expect(s.queued + s.dropped.queue_full).toBe(24);
  });

  it("when the queue overflows it is the OLDEST trace that goes, the newest is delivered", async () => {
    const c = await open();
    const sink = sinkFor(c.url, { maxQueue: 8, flushIntervalMs: 60_000 });
    for (let i = 0; i < 6; i += 1) { sink.record(ev("run.started", { agentId: `agent-n${String(i)}x` }, `o-${String(i)}`)); sink.record(ev("tool.requested", { toolName: "t", callId: "c" }, `o-${String(i)}`)); }
    await sink.flush();
    const wire = c.bodies.join("\n");
    expect(wire).toContain("agent-n5x");
    expect(wire).not.toContain("agent-n0x");
    expect(sink.stats().dropped.queue_full).toBeGreaterThan(0);
  });

  it("api and secret keys that leak into an event are redacted on the wire", async () => {
    const c = await open();
    const sink = sinkFor(c.url, { captureContent: true });
    sink.record(ev("run.started", { agentId: "a" }, "tr-leak"));
    sink.record(withTraceEventDetail(ev("model.requested", { model: "openai:gpt-4o", providerId: "openai", turn: 1 }, "tr-leak"), () => ({ messages: [{ role: "user", content: "my keys are ak-test-1 and sk-test-2 marker-leak" }] })));
    sink.record(withTraceEventDetail(ev("model.responded", { model: "openai:gpt-4o", providerId: "openai", turn: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, "tr-leak"), () => ({ response: { content: "ok" } })));
    sink.record(ev("run.finished", {}, "tr-leak"));
    await sink.flush();
    expect(c.bodies.length).toBeGreaterThan(0);
    // positive control: the surrounding text does reach the wire, so the keys were removed, not absent
    expect(c.bodies.join("")).toContain("marker-leak");
    for (const b of c.bodies) { expect(b).not.toContain("ak-test-1"); expect(b).not.toContain("sk-test-2"); }
  });

  it("delivers a finished run at once (no timer wait) and the span count matches the events", async () => {
    const c = await open();
    const sink = sinkFor(c.url, { flushIntervalMs: 60_000 });
    run(sink, "tr-now", 2);
    // no flush(): with a 60 s timer the only way the POST arrives is the immediate send on run.finished
    for (let i = 0; i < 100 && c.bodies.length === 0; i += 1) { await new Promise((r) => setTimeout(r, 20)); }
    expect(c.bodies).toHaveLength(1);
    expect(spanCount(c.bodies[0]!)).toBeGreaterThanOrEqual(3);
  });

  it("close() drops what is buffered and a closed sink posts nothing more", async () => {
    const c = await open();
    const sink = sinkFor(c.url, { flushIntervalMs: 60_000 });
    sink.record(ev("run.started", { agentId: "a" }, "tr-open"));
    sink.close();
    sink.record(ev("run.finished", {}, "tr-open"));
    await sink.flush();
    expect(c.bodies).toHaveLength(0);
    expect(sink.stats().dropped.closed).toBeGreaterThan(0);
  });
});
