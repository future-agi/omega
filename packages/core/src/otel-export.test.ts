import { describe, expect, it } from "vitest";
import {
  OMEGA_OTEL_EXPORT_PROTOCOL,
  OTLP_SPAN_KIND,
  OTLP_STATUS_CODE,
  toOtelSpans,
  type OtlpKeyValue,
  type OtlpSpan
} from "./otel-export.js";
import { toOpenTelemetryGenAISpans } from "./tracing.js";
import type { JsonObject, TraceEvent } from "./types.js";

function evt(
  id: string,
  traceId: string,
  runId: string,
  kind: TraceEvent["kind"],
  timestamp: string,
  data: JsonObject
): TraceEvent {
  return { id, traceId, runId, kind, timestamp, data };
}

function attr(span: OtlpSpan | undefined, key: string): OtlpKeyValue["value"] | undefined {
  return span?.attributes.find((kv) => kv.key === key)?.value;
}

const TRACE = "trace_otlp";
const RUN = "run_otlp";

/** A run with a root, a model request/response pair, a tool start/finish pair, and two point events. */
function happyTrace(): TraceEvent[] {
  return [
    evt("e1", TRACE, RUN, "run.started", "2026-06-14T00:00:00.000Z", { agentId: "agent_x", sessionId: "sess_x" }),
    evt("e2", TRACE, RUN, "memory.recalled", "2026-06-14T00:00:00.100Z", { count: 1 }),
    evt("e3", TRACE, RUN, "model.requested", "2026-06-14T00:00:00.200Z", { model: "echo", turn: 0 }),
    evt("e4", TRACE, RUN, "model.responded", "2026-06-14T00:00:00.500Z", { turn: 0, hasToolCalls: true }),
    evt("e5", TRACE, RUN, "tool.started", "2026-06-14T00:00:00.600Z", { name: "lookup", callId: "c1" }),
    evt("e6", TRACE, RUN, "tool.finished", "2026-06-14T00:00:00.900Z", { name: "lookup", callId: "c1", ok: true }),
    evt("e7", TRACE, RUN, "learning.captured", "2026-06-14T00:00:01.000Z", { learningItemId: "l1" }),
    evt("e8", TRACE, RUN, "run.finished", "2026-06-14T00:00:01.100Z", { toolResults: 1 })
  ];
}

describe("omega-otel-export/v0", () => {
  it("declares its protocol constant", () => {
    expect(OMEGA_OTEL_EXPORT_PROTOCOL).toBe("omega-otel-export/v0");
  });

  it("maps N mapped events to N OTLP spans, one-to-one with the canonical mapping", () => {
    const events = happyTrace();
    const canonical = toOpenTelemetryGenAISpans(events);
    const otlp = toOtelSpans(events);

    // Falsifiable count: the canonical mapping yields a fixed set of spans for this fixture
    // (root + model + tool + memory point + learning point = 5); the OTLP transform is one-to-one.
    expect(canonical.length).toBe(5);
    expect(otlp.length).toBe(canonical.length);
    expect(otlp.map((s) => s.spanId).sort()).toEqual(canonical.map((s) => s.spanId).sort());
  });

  it("preserves parent linkage: every non-root span points at the root span id", () => {
    const otlp = toOtelSpans(happyTrace());
    const root = otlp.find((s) => s.name.startsWith("invoke_agent"));
    expect(root).toBeDefined();
    // Root span has NO parent.
    expect(root?.parentSpanId).toBeUndefined();

    const children = otlp.filter((s) => s.spanId !== root!.spanId);
    expect(children.length).toBe(4);
    for (const child of children) {
      expect(child.parentSpanId).toBe(root!.spanId);
    }
  });

  it("maps a started/finished pair to ONE span with start < end (nanosecond timing from the events)", () => {
    const otlp = toOtelSpans(happyTrace());
    const tool = otlp.find((s) => s.name === "execute_tool lookup");
    expect(tool).toBeDefined();
    // tool.started 00.600Z, tool.finished 00.900Z -> exactly one span spanning that interval.
    expect(BigInt(tool!.startTimeUnixNano)).toBeLessThan(BigInt(tool!.endTimeUnixNano));
    // 300ms = 300_000_000ns, derived from the event timestamps (NOT wall-clock).
    expect(BigInt(tool!.endTimeUnixNano) - BigInt(tool!.startTimeUnixNano)).toBe(300_000_000n);
    // start is exactly the unix-nano of 2026-06-14T00:00:00.600Z.
    expect(tool!.startTimeUnixNano).toBe((BigInt(Date.parse("2026-06-14T00:00:00.600Z")) * 1_000_000n).toString());
  });

  it("sets span status=ERROR on a failed run (positive)", () => {
    const events: TraceEvent[] = [
      evt("e1", TRACE, RUN, "run.started", "2026-06-14T00:00:00.000Z", { agentId: "agent_x" }),
      evt("e2", TRACE, RUN, "run.failed", "2026-06-14T00:00:00.500Z", { error: "boom" })
    ];
    const otlp = toOtelSpans(events);
    const root = otlp.find((s) => s.name.startsWith("invoke_agent"));
    expect(root?.status.code).toBe(OTLP_STATUS_CODE.ERROR);
    expect(root?.status.message).toBe("boom");
  });

  it("does NOT set ERROR on an ok run (negative control)", () => {
    const otlp = toOtelSpans(happyTrace());
    const root = otlp.find((s) => s.name.startsWith("invoke_agent"));
    expect(root?.status.code).toBe(OTLP_STATUS_CODE.OK);
    expect(root?.status.code).not.toBe(OTLP_STATUS_CODE.ERROR);
    expect(root?.status.message).toBeUndefined();

    // A finished tool is OK, not ERROR.
    const tool = otlp.find((s) => s.name === "execute_tool lookup");
    expect(tool?.status.code).toBe(OTLP_STATUS_CODE.OK);
  });

  it("maps a failed tool (ok:false) to span status=ERROR", () => {
    const events: TraceEvent[] = [
      evt("e1", TRACE, RUN, "run.started", "2026-06-14T00:00:00.000Z", { agentId: "agent_x" }),
      evt("e2", TRACE, RUN, "tool.started", "2026-06-14T00:00:00.100Z", { name: "danger", callId: "c9" }),
      evt("e3", TRACE, RUN, "tool.finished", "2026-06-14T00:00:00.200Z", { name: "danger", callId: "c9", ok: false }),
      evt("e4", TRACE, RUN, "run.finished", "2026-06-14T00:00:00.300Z", {})
    ];
    const otlp = toOtelSpans(events);
    const tool = otlp.find((s) => s.name === "execute_tool danger");
    expect(tool?.status.code).toBe(OTLP_STATUS_CODE.ERROR);
  });

  it("encodes span kind as the OTLP numeric enum (CLIENT for model, INTERNAL otherwise)", () => {
    const otlp = toOtelSpans(happyTrace());
    const model = otlp.find((s) => s.name === "chat echo");
    const root = otlp.find((s) => s.name.startsWith("invoke_agent"));
    expect(model?.kind).toBe(OTLP_SPAN_KIND.CLIENT);
    expect(root?.kind).toBe(OTLP_SPAN_KIND.INTERNAL);
  });

  it("encodes attributes as OTLP KeyValue/AnyValue with correct scalar typing", () => {
    const events: TraceEvent[] = [
      evt("e1", TRACE, RUN, "run.started", "2026-06-14T00:00:00.000Z", { agentId: "agent_x" }),
      evt("e2", TRACE, RUN, "memory.recalled", "2026-06-14T00:00:00.100Z", {
        count: 3,
        ratio: 0.5,
        ok: true,
        label: "hot",
        ids: ["a", "b"],
        meta: { nested: 1 }
      }),
      evt("e3", TRACE, RUN, "run.finished", "2026-06-14T00:00:00.200Z", {})
    ];
    const otlp = toOtelSpans(events);
    const point = otlp.find((s) => s.name === "memory.recalled");
    expect(attr(point, "count")).toEqual({ intValue: "3" });
    expect(attr(point, "ratio")).toEqual({ doubleValue: 0.5 });
    expect(attr(point, "ok")).toEqual({ boolValue: true });
    expect(attr(point, "label")).toEqual({ stringValue: "hot" });
    expect(attr(point, "ids")).toEqual({ arrayValue: { values: [{ stringValue: "a" }, { stringValue: "b" }] } });
    expect(attr(point, "meta")).toEqual({ kvlistValue: { values: [{ key: "nested", value: { intValue: "1" } }] } });
    // The point span also carries gen_ai semantic attributes inherited from the canonical mapping.
    expect(attr(point, "gen_ai.operation.name")).toEqual({ stringValue: "memory" });
  });

  it("is deterministic: identical input yields byte-identical output, with no wall-clock leakage", () => {
    const a = toOtelSpans(happyTrace());
    const b = toOtelSpans(happyTrace());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    // Every nano value is derived from the fixed fixture ISO strings, NOT wall-clock: the root span's
    // start is exactly run.started's timestamp and its end is exactly run.finished's, regardless of when
    // the test runs. (A wall-clock implementation would drift between the two calls above and fail the
    // byte-identical check.)
    const root = a.find((s) => s.name.startsWith("invoke_agent"));
    expect(root?.startTimeUnixNano).toBe((BigInt(Date.parse("2026-06-14T00:00:00.000Z")) * 1_000_000n).toString());
    expect(root?.endTimeUnixNano).toBe((BigInt(Date.parse("2026-06-14T00:00:01.100Z")) * 1_000_000n).toString());
  });

  it("maps every span event timeline entry into OTLP timeUnixNano form", () => {
    const otlp = toOtelSpans(happyTrace());
    const tool = otlp.find((s) => s.name === "execute_tool lookup");
    expect(tool?.events?.map((e) => e.name)).toEqual(["omega.tool.started", "omega.tool.finished"]);
    const started = tool?.events?.[0];
    expect(started?.timeUnixNano).toBe((BigInt(Date.parse("2026-06-14T00:00:00.600Z")) * 1_000_000n).toString());
  });

  it("returns an empty span list for empty input", () => {
    expect(toOtelSpans([])).toEqual([]);
  });
});
