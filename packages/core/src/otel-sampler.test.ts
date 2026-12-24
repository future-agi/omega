import { describe, expect, it, vi } from "vitest";
import { closeDefaultTraceEgress, resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import { resolveOtelEgressFromEnv, toOtlpWireId, traceIsSampled } from "./otel-egress.js";
import type { OtlpTraceExportRequest } from "./otel-egress.js";
import type { JsonObject, TraceEvent } from "./types.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";
const IDS = Array.from({ length: 128 }, (_, index) => `trace-sampler-${index}`);
const PARENT_SAMPLERS = ["parentbased_always_on", "parentbased_always_off", "parentbased_traceidratio"] as const;
type Start = "run.started" | "workflow.started";

function event(traceId: string, id: string, kind: TraceEvent["kind"], data: JsonObject = {}, runId = "root"): TraceEvent {
  return { traceId, id, kind, data, runId, timestamp: "2026-01-01T00:00:00.000Z" };
}

function events(traceId: string, sampled?: boolean, start: Start = "run.started"): TraceEvent[] {
  return [
    event(traceId, "start", start, {
      agentId: "fixture", workflowId: "fixture",
      ...(sampled === undefined ? {} : { traceParent: { traceId, spanId: PARENT, sampled } })
    }),
    event(traceId, "model", "model.requested", { model: "echo", turn: 0 }),
    event(traceId, "answer", "model.responded", { turn: 0 }),
    event(traceId, "tool", "tool.started", { name: "lookup", callId: "c" }),
    event(traceId, "result", "tool.finished", { name: "lookup", callId: "c", ok: true }),
    event(traceId, "end", start === "run.started" ? "run.finished" : "workflow.finished")
  ];
}

function capture(sampler?: string, arg?: string, maxQueue?: number) {
  const bodies: string[] = [];
  const sink = resolveOtelEgressFromEnv({
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
    ...(sampler === undefined ? {} : { OTEL_TRACES_SAMPLER: sampler }),
    ...(arg === undefined ? {} : { OTEL_TRACES_SAMPLER_ARG: arg }),
    ...(maxQueue === undefined ? {} : { OMEGA_OTEL_MAX_QUEUE: String(maxQueue) })
  }, {
    flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      return new Response("{}", { status: 200 });
    }
  });
  if (sink === undefined) throw new Error("Expected an OTLP sink for the fixture endpoint");
  const spans = () => bodies.flatMap((body) => (JSON.parse(body) as OtlpTraceExportRequest)
    .resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
  return { sink, spans };
}

async function expectTrace(sampler: string | undefined, arg: string | undefined, kept: boolean, sampled?: boolean, start: Start = "run.started") {
  const { sink, spans } = capture(sampler, arg);
  const entries = events(TRACE, sampled, start);
  try {
    for (const entry of entries) sink.record(entry);
    await sink.flush();
    const names = ["chat echo", "execute_tool lookup", start === "run.started" ? "invoke_agent fixture" : "invoke_workflow fixture"];
    expect(spans().map((span) => span.name).sort()).toEqual(kept ? names.sort() : []);
    expect(sink.stats().recorded).toBe(kept ? entries.length : 0);
    expect(sink.stats().dropped.sampled_out).toBe(kept ? 0 : entries.length);
    expect(sink.stats().exported).toBe(kept ? names.length : 0);
  } finally { sink.close(); }
}

async function expectRatio(sampler: string | undefined, arg: string | undefined, withParent = false) {
  const ratio = arg === undefined ? 1 : Number(arg);
  const expected = IDS.filter((id) => traceIsSampled(id, ratio));
  if (ratio > 0 && ratio < 1) {
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(IDS.length);
  }
  const { sink, spans } = capture(sampler, arg);
  try {
    for (const [index, traceId] of IDS.entries()) {
      for (const entry of events(traceId, withParent ? index % 2 === 0 : undefined)) sink.record(entry);
    }
    await sink.flush();
    const exported = spans();
    expect([...new Set(exported.map((span) => span.traceId))].sort())
      .toEqual(expected.map((id) => toOtlpWireId(id, 32)).sort());
    for (const traceId of expected) {
      expect(exported.filter((span) => span.traceId === toOtlpWireId(traceId, 32)).map((span) => span.name).sort())
        .toEqual(["chat echo", "execute_tool lookup", "invoke_agent fixture"]);
    }
    expect(sink.stats().recorded).toBe(expected.length * 6);
    expect(sink.stats().dropped.sampled_out).toBe((IDS.length - expected.length) * 6);
    expect(sink.stats().exported).toBe(expected.length * 3);
  } finally { sink.close(); }
}

describe("OTEL_TRACES_SAMPLER selection", () => {
  it("always_on ignores ARG=0 and an unsampled caller", async () => {
    await expectTrace("always_on", "0", true, false);
  });

  it("always_off ignores ARG=1 and a sampled caller", async () => {
    await expectTrace("always_off", "1", false, true);
  });

  it.each(["0", "0.35", "1"])("traceidratio uses ARG=%s and ignores caller flags", async (arg) => {
    await expectRatio("traceidratio", arg, true);
  });

  it("parentbased_always_on keeps roots without a caller despite ARG=0", async () => {
    await expectTrace("parentbased_always_on", "0", true);
  });

  it("parentbased_always_off drops roots without a caller despite ARG=1", async () => {
    await expectTrace("parentbased_always_off", "1", false);
  });

  it.each(["0", "0.35", "1"])("parentbased_traceidratio uses ARG=%s for roots without a caller", async (arg) => {
    await expectRatio("parentbased_traceidratio", arg);
  });

  for (const sampler of PARENT_SAMPLERS) {
    for (const start of ["run.started", "workflow.started"] as const) {
      it(`${sampler} keeps a sampled caller on ${start} despite ARG=0`, async () => {
        await expectTrace(sampler, "0", true, true, start);
      });
      it(`${sampler} counts every unsampled caller event on ${start} despite ARG=1`, async () => {
        await expectTrace(sampler, "1", false, false, start);
      });
    }
  }

  it("unset sampler defaults to keeping all spans even with an unsampled caller", async () => {
    await expectTrace(undefined, undefined, true, false);
  });

  it.each(["0", "0.35", "1"])("unset sampler retains legacy ARG=%s decisions", async (arg) => {
    await expectRatio(undefined, arg, true);
  });

  it("unknown sampler retains legacy ratios and warns once per sink without its value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unknown = "unsupported-sampler-fixture";
    try {
      for (const arg of [undefined, "0", "0.35", "1"]) {
        warn.mockClear();
        await expectRatio(unknown, arg, true);
        expect(warn).toHaveBeenCalledTimes(1);
        const warning = warn.mock.calls.flat().join(" ");
        expect(warning).toContain("OTEL_TRACES_SAMPLER");
        expect(warning).not.toContain(unknown);
      }
    } finally { warn.mockRestore(); }
  });

  it("unset and empty sampler use legacy ratios without a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const sampler of [undefined, "", "   "]) await expectRatio(sampler, "0.35", true);
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it("both ratio samplers default to one for missing and invalid ARG", async () => {
    for (const sampler of ["traceidratio", "parentbased_traceidratio"]) {
      for (const arg of [undefined, "invalid", "-1", "2", "NaN"]) await expectTrace(sampler, arg, true);
    }
  });

  for (const sampled of [true, false]) {
    it(`retains the caller decision sampled=${sampled} across explicit flushes`, async () => {
      const { sink, spans } = capture("parentbased_traceidratio", sampled ? "0" : "1");
      try {
        sink.record(events(TRACE, sampled)[0]!);
        await sink.flush();
        sink.record(event(TRACE, "later", "memory.recalled"));
        await sink.flush();
        sink.record(event(TRACE, "last", "memory.written"));
        sink.record(event(TRACE, "end", "run.finished"));
        await sink.flush();
        // The first flush sent the root unfinished; the batch with run.finished sends it again, finished.
        expect(spans().map((span) => span.name).sort())
          .toEqual(sampled ? ["invoke_agent fixture", "invoke_agent fixture", "memory.recalled", "memory.written"] : []);
        expect(sink.stats().recorded).toBe(sampled ? 4 : 0);
        expect(sink.stats().dropped.sampled_out).toBe(sampled ? 0 : 4);
      } finally { sink.close(); }
    });

    it(`keeps one sampled=${sampled} workflow decision through a child run and its terminal event`, async () => {
      const { sink, spans } = capture("parentbased_traceidratio", sampled ? "0" : "1");
      try {
        sink.record(events(TRACE, sampled, "workflow.started")[0]!);
        for (const entry of events(TRACE, !sampled)) sink.record({ ...entry, runId: "child" });
        sink.record(event(TRACE, "checkpoint", "workflow.checkpointed"));
        sink.record(event(TRACE, "end", "workflow.finished"));
        await sink.flush();
        expect(spans().map((span) => span.name).sort()).toEqual(sampled
          ? ["chat echo", "execute_tool lookup", "invoke_agent fixture", "invoke_workflow fixture", "workflow.checkpointed"] : []);
        expect(sink.stats().recorded).toBe(sampled ? 9 : 0);
        expect(sink.stats().dropped.sampled_out).toBe(sampled ? 0 : 9);
      } finally { sink.close(); }
    });
  }

  it("a root decision is not replaced by a nested run's caller flag", async () => {
    for (const sampled of [true, false]) {
      const { sink, spans } = capture("parentbased_traceidratio", sampled ? "1" : "0");
      try {
        sink.record(events(TRACE, undefined, "workflow.started")[0]!);
        for (const entry of events(TRACE, !sampled)) sink.record({ ...entry, runId: "child" });
        sink.record(event(TRACE, "end", "workflow.finished"));
        await sink.flush();
        expect(spans()).toHaveLength(sampled ? 4 : 0);
        expect(sink.stats().dropped.sampled_out).toBe(sampled ? 0 : 8);
      } finally { sink.close(); }
    }
  });

  it("only run and workflow starts can supply the parent sampling decision", async () => {
    const { sink, spans } = capture("parentbased_traceidratio", "0");
    try {
      sink.record(event(TRACE, "point", "memory.recalled", { traceParent: { traceId: TRACE, spanId: PARENT, sampled: true } }));
      await sink.flush();
      expect(spans()).toEqual([]);
      expect(sink.stats().dropped.sampled_out).toBe(1);
    } finally { sink.close(); }
  });

  it("ignores inherited traceParent and malformed sampled flags", async () => {
    const { sink, spans } = capture("parentbased_traceidratio", "0");
    try {
      const inherited: JsonObject = {};
      Object.setPrototypeOf(inherited, { traceParent: { traceId: TRACE, spanId: PARENT, sampled: true } });
      const data: JsonObject[] = [inherited, { traceParent: null }, { traceParent: { sampled: "true" } }, { traceParent: [] }];
      for (const [index, entry] of data.entries()) {
        const traceId = `invalid-parent-${index}`;
        sink.record(event(traceId, "start", "run.started", entry));
        sink.record(event(traceId, "end", "run.finished"));
      }
      await sink.flush();
      expect(spans()).toEqual([]);
      expect(sink.stats().dropped.sampled_out).toBe(data.length * 2);
    } finally { sink.close(); }
  });
});

describe("parent-based sampling decision lifetime", () => {
  for (const start of ["run.started", "workflow.started"] as const) {
    for (const followUp of ["point events", "nested starts"] as const) {
      it(`parentbased_always_on retains an unsampled ${start} decision under cache pressure for ${followUp}`, async () => {
        const { sink, spans } = capture("parentbased_always_on", undefined, 1);
        try {
          sink.record(events(TRACE, false, start)[0]!);
          sink.record(events("other-active-trace", false)[0]!);
          expect(sink.stats().recorded).toBe(0);
          expect(sink.stats().dropped.sampled_out).toBe(2);
          // Both starts were sampled out: pressure is on decisions, not delivery buffers.
          if (followUp === "point events") {
            sink.record(event(TRACE, "later", "memory.recalled"));
          } else {
            sink.record({ ...events(TRACE, true)[0]!, id: "child-start", runId: "child" });
          }
          await sink.flush();
          expect(spans()).toEqual([]);
          expect(sink.stats().recorded).toBe(0);
          expect(sink.stats().dropped.sampled_out).toBe(3);
          expect(sink.stats().dropped.queue_full).toBe(0);
        } finally { sink.close(); }
      });
    }

    for (const sampled of [true, false]) {
      it(`defers a point event before ${start} until sampled=${sampled} is known`, async () => {
        const { sink, spans } = capture(sampled ? "parentbased_always_off" : "parentbased_always_on");
        const entries = events(TRACE, sampled, start);
        try {
          sink.record(event(TRACE, "early", "memory.recalled"));
          // An unknown parent must not trigger either provisional acceptance or rejection.
          expect(sink.stats().recorded).toBe(0);
          expect(sink.stats().dropped.sampled_out).toBe(0);
          expect(spans()).toEqual([]);
          for (const entry of entries) sink.record(entry);
          await sink.flush();
          const names = ["memory.recalled", "chat echo", "execute_tool lookup",
            start === "run.started" ? "invoke_agent fixture" : "invoke_workflow fixture"];
          expect(spans().map((span) => span.name).sort()).toEqual(sampled ? names.sort() : []);
          expect(sink.stats().recorded).toBe(sampled ? entries.length + 1 : 0);
          expect(sink.stats().dropped.sampled_out).toBe(sampled ? 0 : entries.length + 1);
          expect(sink.stats().dropped.queue_full).toBe(0);
        } finally { sink.close(); }
      });
    }
  }
});

describe("the default sink keeps the sampler setting apart", () => {
  it("two environments differing only in OTEL_TRACES_SAMPLER get two egress sinks", async () => {
    const base = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:9/v1/traces", OMEGA_OTEL_FLUSH_MS: "60000" };
    try {
      const a = resolveDefaultTraceSinkDetail({ ...base, ...{ OTEL_TRACES_SAMPLER: "always_on" } }).egress;
      const b = resolveDefaultTraceSinkDetail({ ...base, ...{ OTEL_TRACES_SAMPLER: "always_off" } }).egress;
      expect(a).toBeDefined(); expect(b).toBeDefined();
      expect(a).not.toBe(b);
    } finally { await closeDefaultTraceEgress(); }
  });
});
