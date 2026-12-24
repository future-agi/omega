/**
 * A long workflow under a caller's trace goes to Future AGI in pieces: nothing is dropped, and what the pieces add up to
 * is what one delivery of the whole trace would have sent.
 */
import { describe, expect, it } from "vitest";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan, OtlpTraceExportRequest } from "./otel-export.js";
import type { JsonObject, TraceEvent } from "./types.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER = { traceId: TRACE, spanId: "00f067aa0ba902b7", sampled: true };
type Row = readonly [kind: string, data?: JsonObject, runId?: string];

function events(rows: readonly Row[]): TraceEvent[] {
  return rows.map(([kind, data = {}, runId = "w"], index) => ({
    id: `evt_${String(index)}`,
    traceId: TRACE,
    runId,
    kind: kind as TraceEvent["kind"],
    data,
    timestamp: new Date(Date.UTC(2026, 0, 1) + index).toISOString(),
  }));
}

/** What one agent run records: eight events, two model calls and a tool call. */
const agentRun = (id: string, agentId = "writer"): Row[] => [
  ["run.started", { agentId, sessionId: "s", traceParent: CALLER }, id],
  ["model.requested", { turn: 1, providerId: "openai:gpt-4o" }, id],
  ["model.responded", { turn: 1, usage: { inputTokens: 1_000, outputTokens: 500 } }, id],
  ["tool.started", { name: "look", callId: `c_${id}` }, id],
  ["tool.finished", { name: "look", callId: `c_${id}`, ok: true }, id],
  ["model.requested", { turn: 2, providerId: "openai:gpt-4o" }, id],
  ["model.responded", { turn: 2, usage: { inputTokens: 2_000, outputTokens: 500 } }, id],
  ["run.finished", {}, id],
];
const started: Row = ["workflow.started", { workflowId: "report", traceParent: CALLER }];
const step = (kind: "started" | "finished", id: string): Row => [
  `workflow.step.${kind}`,
  { stepId: id },
];
const ids = (count: number) => Array.from({ length: count }, (_, index) => `run_${String(index)}`);
/** Steps one after the other. */
const inSequence = (count: number): Row[] =>
  ids(count).flatMap((id) => [step("started", id), ...agentRun(id), step("finished", id)]);
/** Every step at once: each run's first event, then each run's second, and so on. */
const atOnce = (count: number): Row[] => {
  const runs = ids(count).map((id) => agentRun(id));
  return runs[0]!.flatMap((_, index) => runs.map((run) => run[index]!));
};

function collector(options: { maxQueue?: number } = {}) {
  const posts: OtlpTraceExportRequest[] = [];
  const sink = new FutureAgiTraceSink({
    apiKey: "fake",
    secretKey: "fake",
    url: "http://127.0.0.1:4318/fi",
    flushOnExit: false,
    flushIntervalMs: 60_000,
    serviceVersion: "t",
    ...options,
    fetch: async (_url, init) => {
      posts.push(JSON.parse(String(init?.body)) as OtlpTraceExportRequest);
      return new Response("{}", { status: 200 });
    },
  });
  return { sink, posts };
}
const spansOf = (posts: readonly OtlpTraceExportRequest[]): OtlpSpan[] =>
  posts.flatMap((post) => post.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
const byId = (spans: readonly OtlpSpan[]) =>
  [...spans].sort((a, b) => a.spanId.localeCompare(b.spanId));
const projectsOf = (posts: readonly OtlpTraceExportRequest[]) => [
  ...new Set(
    posts.flatMap((post) =>
      post.resourceSpans.map((entry) =>
        JSON.stringify(
          entry.resource.attributes.find((item) => item.key === "project_name")?.value,
        ),
      ),
    ),
  ),
];
const attribute = (span: OtlpSpan | undefined, key: string) => {
  const value = span?.attributes.find((entry) => entry.key === key)?.value;
  return value === undefined ? undefined : Object.values(value)[0];
};
const inOneGo = (run: readonly TraceEvent[]) =>
  spansOf(
    encodeFutureAgiTrace(run, { serviceVersion: "t", projectName: "writer" }).map(
      (request) => JSON.parse(request.body) as OtlpTraceExportRequest,
    ),
  );

describe("a long workflow under a caller's trace", () => {
  it.each([
    ["one step after the other", inSequence(100)],
    ["with every step at once", atOnce(100)],
  ])("sends in pieces the same spans as in one go, each once: %s", async (_name, steps) => {
    const run = events([started, ...steps, ["workflow.finished"]]);
    const { sink, posts } = collector();
    for (const entry of run.slice(0, -1)) sink.record(entry);
    await new Promise((resolve) => setImmediate(resolve));
    expect(posts.length).toBeGreaterThan(1);
    expect(spansOf(posts).filter((span) => span.name.startsWith("invoke_workflow"))).toEqual([]);
    sink.record(run.at(-1)!);
    await sink.flush();
    sink.close();
    // The same cost, timeline, parent and times: no agent run was cut in two.
    expect(byId(spansOf(posts))).toEqual(byId(inOneGo(run)));
    expect(projectsOf(posts)).toHaveLength(1);
    expect(sink.stats()).toMatchObject({ exportedEvents: run.length, queued: 0 });
  });

  it("is one delivery when it is short", async () => {
    const run = events([started, ...inSequence(20), ["workflow.finished"]]);
    const { sink, posts } = collector();
    for (const entry of run) sink.record(entry);
    await sink.flush();
    sink.close();
    expect(posts).toHaveLength(1);
  });

  it.each([
    ["one step after the other", inSequence(100)],
    ["with every step at once", atOnce(60)],
    [
      "with one step longer than the queue",
      [
        ["run.started", { agentId: "writer", traceParent: CALLER }, "long"] as Row,
        ...Array.from({ length: 150 }, (_, index): Row[] => [
          ["tool.started", { name: "look", callId: `l_${String(index)}` }, "long"],
          ["tool.finished", { name: "look", callId: `l_${String(index)}`, ok: true }, "long"],
        ]).flat(),
        ["run.finished", {}, "long"] as Row,
      ],
    ],
  ])("drops nothing when it has more events than the queue holds: %s", async (_name, steps) => {
    const run = events([started, ...steps, ["workflow.finished"]]);
    const { sink, posts } = collector({ maxQueue: 200 });
    for (const entry of run) sink.record(entry);
    await sink.flush();
    sink.close();
    expect(sink.stats().droppedEvents).toMatchObject({ queue_full: 0, post_failed: 0 });
    const spans = spansOf(posts);
    expect(spans.map((span) => span.spanId).sort()).toEqual(
      inOneGo(run)
        .map((span) => span.spanId)
        .sort(),
    );
    expect(spans.find((span) => span.name === "invoke_workflow report")?.status.code).toBe(1);
    expect(projectsOf(posts)).toHaveLength(1);
  });

  it("does not push another workflow's trace out of a queue they share", async () => {
    const runs = Array.from({ length: 10 }, (_, index) =>
      events([started, ...inSequence(10), ["workflow.finished"]]).map((entry) => ({
        ...entry,
        id: `${entry.id}_${String(index)}`,
        traceId: `${TRACE.slice(0, -1)}${index.toString(16)}`,
      })),
    );
    const { sink, posts } = collector({ maxQueue: 200 });
    for (let index = 0; index < runs[0]!.length; index += 1)
      for (const run of runs) sink.record(run[index]!);
    await sink.flush();
    sink.close();
    expect(sink.stats().droppedEvents.queue_full).toBe(0);
    expect(spansOf(posts)).toHaveLength(10 * inOneGo(runs[0]!).length);
  });

  it("counts on its top span the timeline events past the bound", async () => {
    const run = events([started, ...inSequence(200), ["workflow.finished"]]);
    const { sink, posts } = collector({ maxQueue: 50 });
    for (const entry of run) sink.record(entry);
    await sink.flush();
    sink.close();
    const top = spansOf(posts).find((span) => span.name === "invoke_workflow report");
    const own = run.filter((entry) => entry.runId === "w").length;
    expect(Number(attribute(top, "omega.trace.timeline_events_omitted"))).toBe(
      own - top!.events!.length,
    );
    expect(top!.events!.length).toBeGreaterThanOrEqual(200);
  });
});

describe("other long runs with no run.started", () => {
  it("a society of differently named agents stays in one Future AGI project", async () => {
    const phase = (boundary: string): Row => [
      "agent.society.decision",
      {
        type: "society.phase",
        societyId: "crew",
        phase: "execution",
        boundary,
        outcome: "success",
      },
      TRACE,
    ];
    const run = events([
      phase("started"),
      ...ids(100).flatMap((id) => agentRun(id, `agent_${id}`)),
      phase("finished"),
    ]);
    const { sink, posts } = collector();
    for (const entry of run) sink.record(entry);
    await sink.flush();
    sink.close();
    expect(posts.length).toBeGreaterThan(1);
    expect(projectsOf(posts)).toHaveLength(1);
    expect(spansOf(posts).filter((span) => span.name === "society crew")).toHaveLength(1);
  });
});

describe("a custom encodeTrace that holds nothing back", () => {
  const recorder = () => {
    const calls: string[][] = [];
    const sink = new OtelEgressSink({
      endpoint: "http://127.0.0.1:4318",
      flushOnExit: false,
      flushIntervalMs: 60_000,
      fetch: async () => new Response("{}", { status: 200 }),
      encodeTrace: (batch) => {
        calls.push(batch.map((entry) => entry.id));
        return [{ body: "{}", spanCount: 1 }];
      },
    });
    return { sink, calls };
  };
  const run = events([started, ...inSequence(100), ["workflow.finished"]]);

  it("gets every event of a long workflow once", async () => {
    const { sink, calls } = recorder();
    for (const entry of run) sink.record(entry);
    await sink.flush();
    sink.close();
    expect(calls.flat().sort()).toEqual(run.map((entry) => entry.id).sort());
    expect(sink.stats()).toMatchObject({ exportedEvents: run.length, queued: 0 });
  });

  it("is not called for a trace whose last piece took everything", async () => {
    const { sink, calls } = recorder();
    for (const entry of run) if (calls.length === 0) sink.record(entry);
    await sink.flush();
    sink.close();
    expect(calls).toHaveLength(1);
    expect(sink.stats().queued).toBe(0);
  });
});
