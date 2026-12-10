import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { traceEventSpanId } from "@omega/core";
import { regExpTest } from "./own-fields.js";
import { traceCommand } from "./trace-command.js";

type Attribute = { key: string; value: Record<string, string | number | boolean> };
type Span = {
  traceId: string; spanId: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string; attributes: Attribute[];
};
type ExportRequest = {
  resourceSpans: [{ resource: { attributes: Attribute[] }; scopeSpans: [{ scope: { name: string }; spans: Span[] }] }];
};
const timestamp = "2026-01-01T00:00:00.123Z";
const event = (id: string, traceId = "alpha", kind = "run.started", data: Record<string, unknown> = {}) => ({
  id, traceId, runId: traceId, kind, timestamp, data
});
const sample = () => [
  event("root", "alpha", "run.started", { label: "hello", count: 3, ratio: 1.25, enabled: false,
    empty: null, nested: { ignored: true }, array: [1] }),
  event("child", "alpha", "tool.failed", { parentId: "root" }),
  event("grandchild", "alpha", "tool.completed", { parent_id: "child" })
];
const hash = (value: string, bytes: number) => createHash("sha256").update(value).digest().subarray(0, bytes).toString("hex");
async function fixture(run: (file: string, dir: string) => Promise<void>, events = sample()) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-otlp-"));
  try {
    const file = path.join(dir, "traces.json");
    await writeFile(file, JSON.stringify({ events }));
    await run(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function invoke(args: string[]) {
  let text = "";
  const code = await traceCommand(args, { stdout: { write: (chunk) => { text += chunk; } } });
  return { code, text };
}
function document(text: string): ExportRequest { return JSON.parse(text) as ExportRequest; }
function spans(text: string): Span[] { return document(text).resourceSpans[0].scopeSpans[0].spans; }

// Explicit tuple rows keep it.each callbacks strict-TypeScript compatible.
const statusCases: [string, Record<string, unknown>, boolean][] = [
  ["tool.failed", {}, true], ["run.error.detail", {}, true], ["run_failed", {}, true],
  ["run.completed", { error: "failure" }, true], ["run.completed", { status: "error" }, true],
  ["run.completed", { status: "failed" }, true], ["run.completed", { status: { failed: true } }, false],
  ["run.completed", { status: ["failed"] }, false], ["errorless", { error: false }, false]
];

describe("trace export OTLP/JSON", () => {
  it("exports one request with linked spans, hashed ids, nanoseconds and typed primitives", async () => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      const request = document(result.text);
      expect(request.resourceSpans).toHaveLength(1);
      const resource = request.resourceSpans[0];
      expect(resource.resource).toEqual({ attributes: [{ key: "service.name", value: { stringValue: "omega" } }] });
      expect(resource.scopeSpans).toHaveLength(1);
      expect(resource.scopeSpans[0].scope).toEqual({ name: "omega" });
      const rows = resource.scopeSpans[0].spans;
      expect(rows).toHaveLength(3);
      for (const [index, span] of rows.entries()) {
        expect(regExpTest(/^[0-9a-f]{32}$/, span.traceId)).toBe(true);
        expect(regExpTest(/^[0-9a-f]{16}$/, span.spanId)).toBe(true);
        expect(span.traceId).toBe(hash("alpha", 16));
        // A span id is the event id within its run, so two runs of one trace never share one.
        expect(span.spanId).toBe(hash(`${sample()[index]!.runId}\u0000${sample()[index]!.id}`, 8));
        expect(span.startTimeUnixNano).toBe("1767225600123000000");
        expect(span.endTimeUnixNano).toBe(span.startTimeUnixNano);
      }
      expect(rows[0]).not.toHaveProperty("parentSpanId");
      expect(rows[0]).not.toHaveProperty("status");
      expect(rows[0]!.name).toBe("run.started");
      expect(rows[0]!.attributes).toEqual([
        { key: "label", value: { stringValue: "hello" } },
        { key: "count", value: { intValue: "3" } },
        { key: "ratio", value: { doubleValue: 1.25 } },
        { key: "enabled", value: { boolValue: false } },
        { key: "omega.trace_id", value: { stringValue: "alpha" } },
        { key: "omega.event_id", value: { stringValue: "root" } },
        { key: "omega.kind", value: { stringValue: "run.started" } }
      ]);
      expect(rows[1]).toMatchObject({ name: "tool.failed", parentSpanId: rows[0]!.spanId, status: { code: 2 } });
      expect(rows[2]).toMatchObject({ parentSpanId: rows[1]!.spanId });
    });
  });

  it("filters by Omega trace id before exporting spans", async () => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp", "--trace-id", "beta"]);
      expect(result.code).toBe(0);
      expect(spans(result.text)).toHaveLength(1);
      expect(spans(result.text)[0]).toMatchObject({ traceId: hash("beta", 16), spanId: hash("beta\u0000other", 8) });
      const missing = await invoke(["export", "--trace-file", file, "--format", "otlp", "--trace-id", "missing"]);
      expect(missing.code).toBe(1);
      expect(missing.text).toContain("No trace missing");
    }, [...sample(), event("other", "beta")]);
  });

  it("creates an OTLP output file once without overwriting it", async () => {
    await fixture(async (file, dir) => {
      const destination = path.join(dir, "export.json");
      const args = ["export", "--trace-file", file, "--format", "otlp", "--out", destination];
      expect(await invoke(args)).toEqual({ code: 0, text: "" });
      const first = await readFile(destination, "utf8");
      expect(spans(first)).toHaveLength(3);
      expect((await invoke(args)).code).toBe(1);
      expect(await readFile(destination, "utf8")).toBe(first);
      expect((await invoke(["export", "--trace-file", file, "--format", "otlp", "--out", file])).code).toBe(1);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ events: sample() });
    });
  });

  it("refuses bogus formats before opening the trace file", async () => {
    await fixture(async (_file, dir) => {
      const result = await invoke(["export", "--trace-file", path.join(dir, "missing.json"), "--format", "bogus"]);
      expect(result.code).toBe(2);
      expect(result.text).toContain("--format must be jsonl or otlp");
      expect(result.text).not.toContain("ENOENT");
    });
  });

  it("caps attributes at 64 in all (61 data primitives plus the three Omega identifiers)", async () => {
    const data: Record<string, unknown> = { "omega.trace_id": "spoof", "omega.event_id": "spoof", "omega.kind": "spoof", nested: {} };
    for (let i = 0; i < 70; i += 1) data[`field-${i}`] = i;
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      const attributes = spans(result.text)[0]!.attributes;
      expect(attributes).toHaveLength(64);
      expect(attributes.filter((entry) => entry.key.startsWith("field-"))).toHaveLength(61);
      expect(attributes.filter((entry) => entry.key === "omega.kind")).toEqual([{ key: "omega.kind", value: { stringValue: "run.started" } }]);
      expect(attributes.filter((entry) => entry.key === "omega.trace_id")).toEqual([
        { key: "omega.trace_id", value: { stringValue: "alpha" } }
      ]);
      expect(attributes.filter((entry) => entry.key === "omega.event_id")).toEqual([
        { key: "omega.event_id", value: { stringValue: "root" } }
      ]);
    }, [event("root", "alpha", "run.started", data)]);
  });

  it.each(statusCases)("uses the list error rule for %s with %j", async (kind, data, failed) => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      if (failed) expect(spans(result.text)[0]).toHaveProperty("status", { code: 2 });
      else expect(spans(result.text)[0]).not.toHaveProperty("status");
    }, [event("root", "alpha", kind, data)]);
  });

  it("names a span by its data name, keeps its kind as omega.kind, and ends it at a valid data.endedAt no earlier than its start", async () => {
    const nanos = (iso: string, fraction: bigint) => (BigInt(Date.parse(iso)) * 1_000_000n + fraction).toString();
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      const rows = spans(result.text);
      expect(rows.map((row) => row.name)).toEqual(["order-desk", "plan", "tool", "model"]);
      expect(rows.map((row) => row.attributes.find((entry) => entry.key === "omega.kind")?.value)).toEqual(
        ["run", "step", "tool", "model"].map((kind) => ({ stringValue: kind })));
      expect(rows.map((row) => row.startTimeUnixNano)).toEqual(Array.from({ length: 4 }, () => "1767225600123000000"));
      expect(rows.map((row) => row.endTimeUnixNano)).toEqual([
        nanos("2026-01-01T00:00:02Z", 500_000_000n), nanos("2026-01-01T00:00:00Z", 623_456_789n), "1767225600123000000", "1767225600123000000"
      ]);
    }, [
      event("root", "alpha", "run", { name: "order-desk", endedAt: "2026-01-01T00:00:02.500Z" }),
      event("child", "alpha", "step", { name: "plan", parentId: "root", endedAt: "2026-01-01T00:00:00.623456789Z" }),
      event("blank", "alpha", "tool", { name: " ", parentId: "child", endedAt: "not a time" }),
      event("early", "alpha", "model", { parentId: "child", endedAt: "2026-01-01T00:00:00.100Z" })
    ]);
  });

  it("gives one event id in two runs of one trace distinct span ids, each parent within its own run", async () => {
    const inRun = (id: string, runId: string, data: Record<string, unknown> = {}) => ({ id, traceId: "alpha", runId, kind: "step", timestamp, data });
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      const rows = spans(result.text) as Array<Span & { parentSpanId?: string }>;
      expect(new Set(rows.map((row) => row.spanId)).size).toBe(4);
      expect(rows[1]!.parentSpanId).toBe(rows[0]!.spanId);
      expect(rows[3]!.parentSpanId).toBe(rows[2]!.spanId);
      expect(rows[0]!.spanId).toBe(hash("run-a\u0000step:plan:1", 8));
    }, [inRun("step:plan:1", "run-a"), inRun("call-1", "run-a", { parentId: "step:plan:1" }),
      inRun("step:plan:1", "run-b"), inRun("call-1", "run-b", { parentId: "step:plan:1" })] as never);
  });

  it("writes a valid empty request for an empty trace file", async () => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      expect(spans(result.text)).toEqual([]);
    }, []);
  });

  it("rejects invalid timestamps without creating an output file", async () => {
    await fixture(async (file, dir) => {
      const destination = path.join(dir, "export.json");
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp", "--out", destination]);
      expect(result.code).toBe(1);
      expect(result.text).toContain("invalid timestamp");
      await expect(readFile(destination, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    }, [{ ...event("root"), timestamp: "invalid" }]);
  });
});

describe("omega trace export --format otlp exact timestamps", () => {
  const at = (timestamp: string) => [{ id: "only", traceId: "alpha", runId: "alpha", kind: "run.started", timestamp, data: {} }];
  const outcome = (args: string[]) => invoke(args).then((result) => result, () => ({ code: 1, text: "" }));
  it("keeps sub-millisecond precision", async () => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(result.code).toBe(0);
      expect(spans(result.text)[0]!.startTimeUnixNano).toBe((BigInt(Date.parse("2026-01-01T00:00:00Z")) * 1_000_000n + 123_456_789n).toString());
    }, at("2026-01-01T00:00:00.123456789Z") as never);
  });
  it("accepts the largest unsigned 64-bit nanosecond time and refuses one nanosecond more, writing no file", async () => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(spans(result.text)[0]!.startTimeUnixNano).toBe("18446744073709551615");
    }, at("2554-07-21T23:34:33.709551615Z") as never);
    await fixture(async (file, dir) => {
      const out = path.join(dir, "otlp.json");
      expect((await outcome(["export", "--trace-file", file, "--format", "otlp", "--out", out])).code).not.toBe(0);
      await expect(readFile(out, "utf8")).rejects.toThrow();
    }, at("2554-07-21T23:34:33.709551616Z") as never);
  });
  it("refuses a pre-epoch time", async () => {
    await fixture(async (file) => {
      expect((await outcome(["export", "--trace-file", file, "--format", "otlp"])).code).not.toBe(0);
    }, at("1969-12-31T23:59:59.999Z") as never);
  });
});

describe("omega trace export --format otlp timestamp grammar", () => {
  const at = (timestamp: string) => [{ id: "only", traceId: "alpha", runId: "alpha", kind: "run.started", timestamp, data: {} }];
  const outcome = (args: string[]) => invoke(args).then((result) => result, () => ({ code: 1, text: "" }));
  it("keeps nine fraction digits with a lowercase z", async () => {
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "otlp"]);
      expect(spans(result.text)[0]!.startTimeUnixNano).toBe((BigInt(Date.parse("2026-01-01T00:00:00Z")) * 1_000_000n + 123_456_789n).toString());
    }, at("2026-01-01T00:00:00.123456789z") as never);
  });
  it.each<[string]>([["2554-07-21T23:34:33.709551616z"], ["2026-01-01T00:00:00.1234567891Z"], ["2026-01-01T00:00:00.123456789"]])("refuses %s", async (timestamp) => {
    await fixture(async (file) => {
      expect((await outcome(["export", "--trace-file", file, "--format", "otlp"])).code).not.toBe(0);
    }, at(timestamp) as never);
  });
});

// Events shaped field-for-field like the span.custom event a traced() call records: the event timestamp is the end
// time, and the data carries the parent's span id, the real start and end, and an OK or ERROR status.
const rootContextSpanId = "span_00000000";
const tracedPair = () => {
  const outer = { id: "outer-event", traceId: "traced", runId: "traced-run", kind: "span.custom" as const,
    timestamp: "2026-01-01T00:00:05.000Z", data: { name: "outer-step", parentSpanId: rootContextSpanId,
      startTime: "2026-01-01T00:00:01.000Z", endTime: "2026-01-01T00:00:05.000Z", durationMs: 4000, status: "OK" } };
  const inner = { id: "inner-event", traceId: "traced", runId: "traced-run", kind: "span.custom" as const,
    timestamp: "2026-01-01T00:00:03.500Z", data: { name: "inner-step", parentSpanId: traceEventSpanId(outer),
      startTime: "2026-01-01T00:00:02.000Z", endTime: "2026-01-01T00:00:03.500Z", durationMs: 1500, status: "ERROR" } };
  return { outer, inner, events: [inner, outer] };
};

type TracedSpan = Span & { parentSpanId?: string; status?: { code: number } };
const nanos = (iso: string) => String(BigInt(Date.parse(iso)) * 1_000_000n);

describe("trace export OTLP/JSON of traced() spans", () => {
  it("marks a span whose status is ERROR as an error", async () => {
    const { events, inner, outer } = tracedPair();
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      expect(exported.find((span) => span.name === inner.data.name)!.status).toEqual({ code: 2 });
      expect(exported.find((span) => span.name === outer.data.name)!.status).toBeUndefined();
    }, events);
  });

  it("links an inner span to its exported parent", async () => {
    const { events, inner, outer } = tracedPair();
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      const innerSpan = exported.find((span) => span.name === inner.data.name)!;
      const outerSpan = exported.find((span) => span.name === outer.data.name)!;
      expect(innerSpan.parentSpanId).toBe(outerSpan.spanId);
      expect(innerSpan.parentSpanId).toBe(hash(`${outer.runId}\u0000${outer.id}`, 8));
    }, events);
  });

  it("leaves out the parent link when the parent span is not in the export", async () => {
    const { events, outer } = tracedPair();
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      const outerSpan = exported.find((span) => span.name === outer.data.name)!;
      expect(Object.hasOwn(outerSpan, "parentSpanId")).toBe(false);
    }, events);
  });

  it("exports a span from its startTime to its endTime", async () => {
    const { events, inner, outer } = tracedPair();
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text);
      const innerSpan = exported.find((span) => span.name === inner.data.name)!;
      const outerSpan = exported.find((span) => span.name === outer.data.name)!;
      expect([innerSpan.startTimeUnixNano, innerSpan.endTimeUnixNano]).toEqual([nanos(inner.data.startTime), nanos(inner.data.endTime)]);
      expect([outerSpan.startTimeUnixNano, outerSpan.endTimeUnixNano]).toEqual([nanos(outer.data.startTime), nanos(outer.data.endTime)]);
    }, events);
  });

  it("keeps the event timestamp when startTime is later than endTime", async () => {
    const { outer } = tracedPair();
    const backwards = { ...outer, data: { ...outer.data, startTime: outer.data.endTime, endTime: "2026-01-01T00:00:01.000Z" } };
    await fixture(async (file) => {
      const [span] = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text);
      expect([span!.startTimeUnixNano, span!.endTimeUnixNano]).toEqual([nanos(outer.timestamp), nanos(outer.timestamp)]);
    }, [backwards]);
  });

  it("prefers parentId over parentSpanId when both are present", async () => {
    const { inner, outer } = tracedPair();
    const both = { ...inner, data: { ...inner.data, parentId: "other-event" } };
    const other = { ...outer, id: "other-event", data: { ...outer.data, name: "other-step" } };
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      expect(exported.find((span) => span.name === "inner-step")!.parentSpanId)
        .toBe(exported.find((span) => span.name === "other-step")!.spanId);
    }, [both, outer, other]);
  });

  it("links a traced() span whose parent is a tool call to that tool's exported span", async () => {
    const { inner } = tracedPair();
    const tool = { id: "tool-event", traceId: "traced", runId: "traced-run", kind: "tool.started" as const,
      timestamp: "2026-01-01T00:00:01.500Z", data: { name: "lookup-tool" } };
    const underTool = { ...inner, data: { ...inner.data, parentSpanId: traceEventSpanId(tool) } };
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      expect(exported.find((span) => span.name === "inner-step")!.parentSpanId).toBe(exported.find((span) => span.name === "lookup-tool")!.spanId);
    }, [underTool, tool]);
  });

  it("links each run's traced() spans within that run when two runs share one trace and reuse event ids", async () => {
    const { inner, outer } = tracedPair();
    const events = [
      { ...inner, runId: "run-one", data: { ...inner.data, name: "inner-one" } },
      { ...outer, runId: "run-one", data: { ...outer.data, name: "outer-one" } },
      { ...inner, runId: "run-two", data: { ...inner.data, name: "inner-two" } },
      { ...outer, runId: "run-two", data: { ...outer.data, name: "outer-two" } }
    ];
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      const byName = (name: string) => exported.find((span) => span.name === name)!;
      expect(byName("inner-one").parentSpanId).toBe(byName("outer-one").spanId);
      expect(byName("inner-two").parentSpanId).toBe(byName("outer-two").spanId);
      expect(byName("outer-one").spanId).not.toBe(byName("outer-two").spanId);
    }, events);
  });

  it("reads startTime, endTime and parentSpanId only on traced() spans, as core's exporter does", async () => {
    const { outer } = tracedPair();
    const other = { id: "step-event", traceId: "traced", runId: "traced-run", kind: "model.requested" as const,
      timestamp: "2026-01-01T00:00:04.000Z", data: { name: "plain-step", parentSpanId: traceEventSpanId(outer),
        startTime: "2026-01-01T00:00:02.000Z", endTime: "2026-01-01T00:00:03.000Z" } };
    await fixture(async (file) => {
      const exported = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      const plain = exported.find((span) => span.name === "plain-step")!;
      expect(Object.hasOwn(plain, "parentSpanId")).toBe(false);
      expect([plain.startTimeUnixNano, plain.endTimeUnixNano]).toEqual([nanos(other.timestamp), nanos(other.timestamp)]);
    }, [other, outer]);
  });

  it("never makes a traced() span its own parent", async () => {
    const { outer } = tracedPair();
    const selfParent = { ...outer, data: { ...outer.data, parentSpanId: traceEventSpanId(outer) } };
    await fixture(async (file) => {
      const [span] = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      expect(Object.hasOwn(span!, "parentSpanId")).toBe(false);
    }, [selfParent]);
  });

  it("keeps the event timestamp when endTime is later than the event, which core records as the span ends", async () => {
    const { outer } = tracedPair();
    const late = { ...outer, data: { ...outer.data, endTime: "2026-01-01T00:00:09.000Z" } };
    await fixture(async (file) => {
      const [span] = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text);
      expect([span!.startTimeUnixNano, span!.endTimeUnixNano]).toEqual([nanos(outer.timestamp), nanos(outer.timestamp)]);
    }, [late]);
  });

  it.each(["ERROR", "Error", "error", "FAILED", "Failed"])("treats status %s as an error, in any letter case", async (status) => {
    const { outer } = tracedPair();
    await fixture(async (file) => {
      const [span] = spans((await invoke(["export", "--trace-file", file, "--format", "otlp"])).text) as TracedSpan[];
      expect(span!.status).toEqual({ code: 2 });
    }, [{ ...outer, data: { ...outer.data, status } }]);
  });

  it("writes jsonl export bytes unchanged", async () => {
    const { events } = tracedPair();
    await fixture(async (file) => {
      const result = await invoke(["export", "--trace-file", file, "--format", "jsonl"]);
      expect(result.text).toBe(events.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    }, events);
  });
});
