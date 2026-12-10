import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileTraceSink,
  InMemoryTraceSink,
  toOpenTelemetryGenAIExport,
  toOpenTelemetryGenAISpans,
  traceEvent,
  type TraceEvent
} from "./index.js";

function run(traceId: string, runId: string, count: number): TraceEvent[] {
  return Array.from({ length: count }, (_, index) =>
    traceEvent(traceId, runId, index === 0 ? "run.started" : "memory.recalled", { agentId: "a", count: index })
  );
}

describe("eval-suite spans", () => {
  it("exports a root span for an eval suite, so no span points at a parent the export lacks", () => {
    const events = [
      traceEvent("trace_eval", "eval_1", "eval.suite.started", { suiteId: "smoke", caseCount: 1, agentId: "a" }),
      traceEvent("trace_eval", "eval_1", "eval.suite.finished", {
        suiteId: "smoke",
        passed: true,
        score: 1,
        passedCases: 1,
        failedCases: 0
      })
    ];
    const spans = toOpenTelemetryGenAISpans(events);
    const ids = new Set(spans.map((span) => span.spanId));
    for (const span of spans) {
      if (span.parentSpanId !== undefined) expect(ids.has(span.parentSpanId)).toBe(true);
    }
    const root = spans.find((span) => span.parentSpanId === undefined);
    expect(root).toMatchObject({ name: "eval_suite smoke", status: { code: "OK" } });
    expect(root?.attributes["gen_ai.operation.name"]).toBe("eval");
    expect(spans.filter((span) => span.parentSpanId === root?.spanId).map((span) => span.name)).toEqual([
      "eval.suite.started",
      "eval.suite.finished"
    ]);
  });
});

describe("InMemoryTraceSink bound", () => {
  it("is unbounded unless maxEvents is set", () => {
    const sink = new InMemoryTraceSink();
    for (const event of run("t1", "r1", 50)) sink.record(event);
    expect(sink.events).toHaveLength(50);
    expect(sink.maxEvents).toBeUndefined();
  });

  it("evicts whole traces, oldest first, and keeps the live array", async () => {
    const sink = new InMemoryTraceSink({ maxEvents: 6 });
    const events = sink.events;
    for (const event of run("t1", "r1", 3)) sink.record(event);
    for (const event of run("t2", "r2", 3)) sink.record(event);
    expect(sink.events).toHaveLength(6);
    sink.record(traceEvent("t3", "r3", "run.started", { agentId: "a" }));

    expect(sink.events).toBe(events);
    expect(await sink.list("t1")).toEqual([]);
    expect(await sink.list("t2")).toHaveLength(3);
    expect(await sink.list("t3")).toHaveLength(1);
    expect(sink.events.length).toBeLessThanOrEqual(6);
  });

  it("drops the oldest events of a single trace that outgrows the bound", async () => {
    const sink = new InMemoryTraceSink({ maxEvents: 4 });
    const all = run("t1", "r1", 10);
    for (const event of all) sink.record(event);
    const kept = await sink.list("t1");
    expect(kept.length).toBeLessThanOrEqual(4);
    expect(kept).toEqual(all.slice(all.length - kept.length));
  });

  it("evicts down to 90% of the bound, so the next records do not each evict again", () => {
    const sink = new InMemoryTraceSink({ maxEvents: 100 });
    const all = run("t1", "r1", 111);
    for (const event of all.slice(0, 101)) sink.record(event);
    expect(sink.events).toEqual(all.slice(11, 101));
    for (const event of all.slice(101, 111)) sink.record(event);
    expect(sink.events).toEqual(all.slice(11, 111));
  });

  it("evicts whole traces until the sink is at 90% of the bound", async () => {
    const sink = new InMemoryTraceSink({ maxEvents: 100 });
    for (let trace = 0; trace < 10; trace += 1) for (const event of run(`t${trace}`, `r${trace}`, 10)) sink.record(event);
    sink.record(traceEvent("t10", "r10", "run.started", { agentId: "a" }));
    expect(await sink.list("t0")).toEqual([]);
    expect(await sink.list("t1")).toEqual([]);
    expect(await sink.list("t2")).toHaveLength(10);
    expect(sink.events.length).toBeLessThanOrEqual(90);
  });

  it("clears one trace or everything", async () => {
    const sink = new InMemoryTraceSink();
    for (const event of [...run("t1", "r1", 2), ...run("t2", "r2", 2)]) sink.record(event);
    sink.clear("t1");
    expect(await sink.list()).toHaveLength(2);
    sink.clear();
    expect(sink.events).toHaveLength(0);
  });

  it("rejects a bound that is not a positive integer", () => {
    expect(() => new InMemoryTraceSink({ maxEvents: 0 })).toThrow(/maxEvents/);
  });
});

describe("FileTraceSink appends", () => {
  it("appends each event in place instead of rewriting the file, and stays valid JSON", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-append-"));
    const filePath = path.join(dir, "trace.json");
    const sink = new FileTraceSink(filePath);
    const events = run("t1", "r1", 200);
    await sink.record(events[0]!);
    const first = await stat(filePath);
    for (const event of events.slice(1)) await sink.record(event);
    const last = await stat(filePath);

    // A rewrite goes through a temporary file and a rename, which gives the path a new inode.
    expect(last.ino).toBe(first.ino);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual(events);
    expect(await new FileTraceSink(filePath).list("t1")).toEqual(events);
  });

  it("keeps concurrent records in order", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-concurrent-"));
    const filePath = path.join(dir, "trace.json");
    const sink = new FileTraceSink(filePath);
    const events = run("t1", "r1", 50);
    await Promise.all(events.map((event) => sink.record(event)));
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual(events);
  });

  it("two sinks on one path interleave without corrupting the file or losing events", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-two-"));
    const filePath = path.join(dir, "trace.json");
    const a = new FileTraceSink(filePath);
    const b = new FileTraceSink(filePath);
    const events = run("t1", "r1", 8);
    for (const [index, event] of events.entries()) await (index % 2 === 0 ? a : b).record(event);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual(events);
    expect(await new FileTraceSink(filePath).list()).toEqual(events);
  });

  it("two sinks on one path recording at the same time keep every event and valid JSON", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-two-concurrent-"));
    const filePath = path.join(dir, "trace.json");
    const a = new FileTraceSink(filePath);
    const b = new FileTraceSink(path.join(dir, ".", "trace.json"));
    const events = run("t1", "r1", 40);
    await Promise.all(events.map((event, index) => (index % 2 === 0 ? a : b).record(event)));
    const written = JSON.parse(await readFile(filePath, "utf8")) as TraceEvent[];
    expect([...written].sort((x, y) => x.id.localeCompare(y.id))).toEqual([...events].sort((x, y) => x.id.localeCompare(y.id)));
  });

  it("starts over cleanly when the file is truncated or removed under it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-rotated-"));
    const filePath = path.join(dir, "trace.json");
    const sink = new FileTraceSink(filePath);
    const events = run("t1", "r1", 3);
    await sink.record(events[0]!);
    await sink.record(events[1]!);
    await writeFile(filePath, "", "utf8"); // logrotate copytruncate
    await sink.record(events[2]!);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual([events[2]]);
  });

  it("loads a legacy pretty-printed array and appends after it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-legacy-"));
    const filePath = path.join(dir, "trace.json");
    const legacy = run("t1", "r1", 3);
    await writeFile(filePath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    const sink = new FileTraceSink(filePath);
    const more = run("t1", "r1", 2);
    for (const event of more) await sink.record(event);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual([...legacy, ...more]);
    expect(await new FileTraceSink(filePath).list()).toEqual([...legacy, ...more]);
  });
});

describe("FileTraceSink recovers from a cut-short append", () => {
  async function tornFile(name: string, tail: string): Promise<{ filePath: string; events: TraceEvent[] }> {
    const dir = await mkdtemp(path.join(tmpdir(), `omega-trace-torn-${name}-`));
    const filePath = path.join(dir, "trace.json");
    const sink = new FileTraceSink(filePath);
    const events = run("t1", "r1", 3);
    for (const event of events) await sink.record(event);
    const whole = await readFile(filePath, "utf8");
    // The append overwrites the closing "\n]\n" in place; a crash can leave any prefix of it.
    await writeFile(filePath, whole.slice(0, whole.length - 3) + tail, "utf8");
    return { filePath, events };
  }

  it("keeps every complete event before a partial last line, and the next record rewrites valid JSON", async () => {
    const { filePath, events } = await tornFile("partial", ',\n{"id":"ev_cut","traceId":"t1","ru');
    const sink = new FileTraceSink(filePath);
    expect(await sink.list()).toEqual(events);
    const more = run("t1", "r1", 1)[0]!;
    await sink.record(more);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual([...events, more]);
  });

  it("recovers when only the separator was written over the closing bracket", async () => {
    const { filePath, events } = await tornFile("separator", ",]\n");
    expect(await new FileTraceSink(filePath).list()).toEqual(events);
  });

  it("still rejects a file that is not a trace array", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-garbage-"));
    const filePath = path.join(dir, "trace.json");
    await writeFile(filePath, "not json at all\n", "utf8");
    await expect(new FileTraceSink(filePath).list()).rejects.toThrow();
    await writeFile(filePath, '[\n{"id":"a"\n{"id":"b"}\n]\n', "utf8");
    await expect(new FileTraceSink(filePath).list()).rejects.toThrow();
  });
});

describe("GenAI exporters filter event data", () => {
  const events = [
    traceEvent("trace_q", "run_q", "run.started", { agentId: "desk", sessionId: "s-1" }),
    traceEvent("trace_q", "run_q", "memory.recalled", { query: "Where is A-1042?", count: 1 }),
    traceEvent("trace_q", "run_q", "tool.started", { name: "lookup", callId: "c1", input: { order: "A-1042" } }),
    traceEvent("trace_q", "run_q", "tool.finished", { name: "lookup", callId: "c1", ok: true, content: "shipped" }),
    traceEvent("trace_q", "run_q", "run.finished", { toolResults: 1 })
  ];

  it("leaves free-text event data out of the export by default", () => {
    const body = JSON.stringify(toOpenTelemetryGenAIExport(events));
    expect(body).not.toContain("Where is A-1042?");
    expect(body).not.toContain("A-1042");
    expect(body).not.toContain("shipped");
    const recall = toOpenTelemetryGenAIExport(events).spans.find((span) => span.name === "memory.recalled");
    expect(recall?.attributes).toMatchObject({ count: 1, "omega.event.kind": "memory.recalled" });
  });

  it("exports every event field with eventDataAllowlist: \"all\"", () => {
    const exported = toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" });
    const recall = exported.spans.find((span) => span.name === "memory.recalled");
    expect(recall?.attributes.query).toBe("Where is A-1042?");
    expect(JSON.stringify(exported)).toContain("shipped");
  });
});
