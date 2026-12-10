import { describe, expect, it } from "vitest";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { resolveOtelEgressFromEnv, toOtlpWireId } from "./otel-egress.js";
import { toOtelSpans, type OtlpKeyValue, type OtlpSpan, type OtlpSpanEvent } from "./otel-export.js";
import { toOpenTelemetryGenAISpans } from "./otel-genai-spans.js";
import type { JsonObject, TraceEvent } from "./types.js";

const EVENT = "gen_ai.evaluation.result";
const NAME = "gen_ai.evaluation.name";
const SCORE = "gen_ai.evaluation.score.value";
const LABEL = "gen_ai.evaluation.score.label";
const EXPLANATION = "gen_ai.evaluation.explanation";
const SWITCH = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT";
type Format = "OTLP" | "Future AGI";
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attrs = (item: { attributes?: readonly OtlpKeyValue[] }) => Object.fromEntries((item.attributes ?? []).map(({ key, value }) => [key, value]));
const evaluations = (span: OtlpSpan) => (span.events ?? []).filter((item) => item.name === EVENT);
const rootOf = (spans: OtlpSpan[], runId = "evaluated-run") => spans.find((span) =>
  span.name.startsWith("invoke_agent ") && JSON.stringify(attrs(span)["omega.run.id"]) === JSON.stringify({ stringValue: runId }))!;
const evaluationOf = (spans: OtlpSpan[], caseId = "case-one", runId = "evaluated-run") => spans.find((span) =>
  span.name === `evaluate ${caseId}` && JSON.stringify(attrs(span)["omega.run.id"]) === JSON.stringify({ stringValue: runId }))!;
const resultOf = (span: OtlpSpan, name: string): OtlpSpanEvent => evaluations(span).find((item) =>
  JSON.stringify(attrs(item)[NAME]) === JSON.stringify({ stringValue: name }))!;

function event(id: string, kind: TraceEvent["kind"], data: JsonObject, runId = "evaluated-run", second = 0): TraceEvent {
  return { id: `${runId}-${id}`, kind, data, runId, traceId: "evaluation-trace",
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString() };
}

function caseData(overrides: JsonObject = {}): JsonObject {
  return { suiteId: "suite", caseId: "case-one", passed: false, score: 0.5, judgeResults: [
    { id: "exact", kind: "output.exact", passed: true, score: 1, required: true, reason: "PRIVATE_JUDGE_REASON" },
    { id: "quality", kind: "output.contains", passed: false, score: 0, required: false, reason: "PRIVATE_OTHER_REASON" }
  ], ...overrides };
}

function fixture(data = caseData()): TraceEvent[] {
  return [
    event("suite", "eval.suite.started", { suiteId: "suite" }, "suite-run"),
    event("start", "run.started", { agentId: "fixture" }),
    event("other", "run.started", { agentId: "other" }, "other-run"),
    event("result", "eval.case.finished", data, "evaluated-run", 2)
  ];
}

function liveSink(format: Format, capture?: string) {
  const bodies: string[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(String(init?.body)); return new Response("{}", { status: 200 });
  };
  const options = { flushOnExit: false, flushIntervalMs: 60_000, fetch };
  const sink = format === "Future AGI"
    ? new FutureAgiTraceSink({ ...options, apiKey: "a", secretKey: "b", url: "http://127.0.0.1:4318/tracer/v1/traces" })
    : resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", [SWITCH]: capture }, options)!;
  return { sink, bodies };
}

async function exportEvents(format: Format, events: TraceEvent[], capture?: string): Promise<OtlpSpan[]> {
  // Deliberately use Future AGI's default captureContent=true: judge reasons must still stay private.
  if (format === "Future AGI") return encodeFutureAgiTrace(events).flatMap(({ body }) => spansOf(body));
  const { sink, bodies } = liveSink(format, capture);
  try {
    for (const item of events) sink.record(item);
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

for (const format of ["OTLP", "Future AGI"] as const) describe(`${format} GenAI evaluation results`, () => {
  it("attaches judge and overall results to a short evaluate child, preserving timeline and point spans", async () => {
    const spans = await exportEvents(format, fixture());
    const root = rootOf(spans);
    const evaluation = evaluationOf(spans);
    expect(evaluation.parentSpanId).toBe(root.spanId);
    expect(evaluation.traceId).toBe(root.traceId);
    expect(evaluation.kind).toBe(1);
    expect(evaluation.startTimeUnixNano).toBe("1767225602000000000");
    expect(evaluation.endTimeUnixNano).toBe(evaluation.startTimeUnixNano);
    expect(attrs(evaluation)["gen_ai.operation.name"]).toEqual({ stringValue: "evaluate" });
    if (format === "Future AGI") expect(attrs(evaluation)["fi.span.kind"]).toEqual({ stringValue: "EVALUATOR" });
    expect(evaluations(evaluation)).toHaveLength(3);
    expect(attrs(resultOf(evaluation, "exact"))).toEqual({ [NAME]: { stringValue: "exact" }, [SCORE]: { doubleValue: 1 }, [LABEL]: { stringValue: "pass" } });
    expect(attrs(resultOf(evaluation, "quality"))).toEqual({ [NAME]: { stringValue: "quality" }, [SCORE]: { doubleValue: 0 }, [LABEL]: { stringValue: "fail" } });
    expect(attrs(resultOf(evaluation, "case-one"))).toEqual({ [NAME]: { stringValue: "case-one" }, [SCORE]: { doubleValue: 0.5 }, [LABEL]: { stringValue: "fail" } });
    expect(evaluations(evaluation).every((item) => item.timeUnixNano === evaluation.startTimeUnixNano)).toBe(true);
    expect(root.events?.some((item) => item.name === "omega.eval.case.finished")).toBe(true);
    const point = spans.find((span) => span.name === "eval.case.finished")!;
    expect(point.parentSpanId).toBe(root.spanId);
    expect(point.traceId).toBe(root.traceId);
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
    for (const span of spans.filter((span) => span !== evaluation)) expect(evaluations(span)).toHaveLength(0);
    expect(JSON.stringify(spans)).not.toContain("PRIVATE_JUDGE_REASON");
    expect(JSON.stringify(spans)).not.toContain("PRIVATE_OTHER_REASON");
  });

  it.each([undefined, "true"])("exports a post-terminal evaluation on the next flush without retaining the root (capture=%s)", async (capture) => {
    const { sink, bodies } = liveSink(format, capture);
    try {
      sink.record(event("start", "run.started", { agentId: "fixture" }));
      sink.record(event("end", "run.finished", {}, "evaluated-run", 1));
      await sink.flush();
      expect(bodies).toHaveLength(1);
      expect(sink.stats().queued).toBe(0);
      const root = rootOf(spansOf(bodies[0]!));
      expect(evaluations(root)).toHaveLength(0);
      sink.record(event("result", "eval.case.finished", caseData(), "evaluated-run", 2));
      expect(bodies).toHaveLength(1);
      expect(sink.stats().queued).toBe(1);
      await sink.flush();
      expect(bodies).toHaveLength(2);
      expect(sink.stats().queued).toBe(0);
      const second = spansOf(bodies[1]!);
      expect(rootOf(second)).toBeUndefined();
      const evaluation = evaluationOf(second);
      expect(evaluation.parentSpanId).toBe(root.spanId);
      expect(evaluation.traceId).toBe(root.traceId);
      expect(evaluation.kind).toBe(1);
      expect(evaluation.startTimeUnixNano).toBe("1767225602000000000");
      expect(evaluation.endTimeUnixNano).toBe(evaluation.startTimeUnixNano);
      expect(attrs(evaluation)["gen_ai.operation.name"]).toEqual({ stringValue: "evaluate" });
      expect(evaluations(evaluation)).toHaveLength(3);
      expect(attrs(resultOf(evaluation, "exact"))[SCORE]).toEqual({ doubleValue: 1 });
      expect(attrs(resultOf(evaluation, "quality"))[SCORE]).toEqual({ doubleValue: 0 });
      expect(attrs(resultOf(evaluation, "case-one"))[SCORE]).toEqual({ doubleValue: 0.5 });
      expect(attrs(resultOf(evaluation, "exact"))[EXPLANATION]).toEqual(format === "OTLP" && capture === "true"
        ? { stringValue: "PRIVATE_JUDGE_REASON" } : undefined);
      if (format === "Future AGI") expect(attrs(evaluation)["fi.span.kind"]).toEqual({ stringValue: "EVALUATOR" });
      await sink.flush();
      expect(bodies).toHaveLength(2);
    } finally { sink.close(); }
  });

  it("exports a standalone evaluation without run.started using the deterministic evaluated root parent", async () => {
    const spans = await exportEvents(format, [event("result", "eval.case.finished", caseData(), "evaluated-run", 2)]);
    const evaluation = evaluationOf(spans);
    const root = rootOf(toOtelSpans([event("start", "run.started", { agentId: "fixture" })]));
    expect(evaluation.parentSpanId).toBe(toOtlpWireId(root.spanId, 16));
    expect(evaluation.traceId).toBe(toOtlpWireId(root.traceId, 32));
    expect(evaluations(evaluation)).toHaveLength(3);
    expect(rootOf(spans)).toBeUndefined();
  });

  it("distinguishes evaluator errors from ordinary failing scores without exporting the error text", async () => {
    const spans = await exportEvents(format, fixture(caseData({ error: "PRIVATE_EVALUATOR_FAILURE" })));
    const results = evaluations(evaluationOf(spans));
    expect(results).toHaveLength(3);
    for (const result of results) expect(attrs(result)["error.type"]).toEqual({ stringValue: "evaluation_error" });
    expect(JSON.stringify(spans)).not.toContain("PRIVATE_EVALUATOR_FAILURE");
    const normal = evaluations(evaluationOf(await exportEvents(format, fixture())));
    expect(normal).toHaveLength(3);
    for (const result of normal) expect(attrs(result)["error.type"]).toBeUndefined();
  });

  it("omits non-finite scores and encodes finite signed and integral scores as doubles", async () => {
    const judges = [NaN, Infinity, -Infinity, -0.5, 0, 1].map((score, i) => ({ id: `judge-${i}`, score, passed: i > 2 }));
    const evaluation = evaluationOf(await exportEvents(format, fixture(caseData({ score: NaN, judgeResults: judges }))));
    expect(evaluations(evaluation)).toHaveLength(7);
    expect(attrs(resultOf(evaluation, "case-one"))[SCORE]).toBeUndefined();
    for (let i = 0; i < 3; i += 1) expect(attrs(resultOf(evaluation, `judge-${i}`))[SCORE]).toBeUndefined();
    for (let i = 3; i < judges.length; i += 1) expect(attrs(resultOf(evaluation, `judge-${i}`))[SCORE]).toEqual({ doubleValue: judges[i]!.score });
  });

  it("ignores inherited result fields, judge array entries and event data", async () => {
    const inheritedJudge = Object.assign(Object.create({ score: 1, passed: true, reason: "INHERITED_REASON", error: "inherited" }), { id: "own-judge" }) as JsonObject;
    const judges = [inheritedJudge, Object.create({ id: "inherited-id", score: 1, passed: true })] as JsonObject[];
    judges.length = 3;
    Object.setPrototypeOf(judges, Object.assign(Object.create(Array.prototype), { 2: { id: "inherited-slot", score: 1, passed: true } }));
    const data = Object.assign(Object.create({ passed: true, score: 1, error: "inherited" }), { caseId: "own-case", judgeResults: judges }) as JsonObject;
    const inheritedData = Object.assign(Object.create({ data: caseData({ caseId: "inherited-data" }) }), {
      id: "inherited-data-event", kind: "eval.case.finished", runId: "evaluated-run", traceId: "evaluation-trace", timestamp: "2026-01-01T00:00:03.000Z"
    }) as TraceEvent;
    const spans = await exportEvents(format, [...fixture(data), inheritedData], "true");
    const evaluation = evaluationOf(spans, "own-case");
    expect(spans.flatMap(evaluations)).toHaveLength(2);
    expect(attrs(resultOf(evaluation, "own-case"))).toEqual({ [NAME]: { stringValue: "own-case" } });
    expect(attrs(resultOf(evaluation, "own-judge"))).toEqual({ [NAME]: { stringValue: "own-judge" } });
    const inheritedResults = Object.assign(Object.create({ judgeResults: [{ id: "inherited-list", score: 1 }], caseId: "inherited-case" }), { passed: true }) as JsonObject;
    const mixed = await exportEvents(format, [...fixture(), event("inherited-results", "eval.case.finished", inheritedResults)]);
    expect(mixed.flatMap(evaluations)).toHaveLength(3);
  });

  it("limits each evaluate span to 64 results while retaining each case overall result", async () => {
    const judges = Array.from({ length: 100 }, (_, i) => ({ id: `judge-${i}`, score: 1, passed: true }));
    const events = [...fixture(caseData({ judgeResults: judges })), event("repeat", "eval.case.finished", caseData({ caseId: "case-two" }), "evaluated-run", 3),
      event("other-result", "eval.case.finished", caseData(), "other-run", 4)];
    const spans = await exportEvents(format, events);
    const evaluation = evaluationOf(spans);
    expect(evaluations(evaluation)).toHaveLength(64);
    expect(resultOf(evaluation, "case-one")).toBeDefined();
    expect(rootOf(spans).events?.filter((item) => item.name === "omega.eval.case.finished")).toHaveLength(2);
    expect(spans.filter((span) => span.name === "eval.case.finished")).toHaveLength(3);
    expect(evaluations(evaluationOf(spans, "case-two"))).toHaveLength(3);
    expect(evaluations(evaluationOf(spans, "case-one", "other-run"))).toHaveLength(3);
  });

  it("gives multiple smaller case records independent result budgets and span identities", async () => {
    const judges = Array.from({ length: 40 }, (_, i) => ({ id: `judge-${i}`, score: 1, passed: true }));
    const spans = await exportEvents(format, [...fixture(caseData({ judgeResults: judges })),
      event("repeat", "eval.case.finished", caseData({ caseId: "case-two", judgeResults: judges }), "evaluated-run", 3)]);
    const first = evaluationOf(spans), second = evaluationOf(spans, "case-two");
    expect(evaluations(first)).toHaveLength(41);
    expect(evaluations(second)).toHaveLength(41);
    expect(resultOf(first, "case-one")).toBeDefined();
    expect(resultOf(second, "case-two")).toBeDefined();
    expect(second.spanId).not.toBe(first.spanId);
    expect(second.parentSpanId).toBe(first.parentSpanId);
  });

  it("does not accept forged evaluation measurements from event data", async () => {
    const spans = await exportEvents(format, fixture(caseData({ [NAME]: "forged", [SCORE]: 99, [LABEL]: "forged" })));
    expect(evaluations(evaluationOf(spans))).toHaveLength(3);
    for (const span of spans) for (const key of [NAME, SCORE, LABEL]) {
      expect(attrs(span)[key]).toBeUndefined();
      for (const item of span.events ?? []) if (item.name !== EVENT) expect(attrs(item)[key]).toBeUndefined();
    }
  });

  it("does not accept forged explanation attributes from event data", async () => {
    const spans = await exportEvents(format, fixture(caseData({ [EXPLANATION]: "FORGED_EXPLANATION" })), "true");
    expect(evaluations(evaluationOf(spans))).toHaveLength(3);
    expect(JSON.stringify(spans)).not.toContain("FORGED_EXPLANATION");
  });
});

describe("Public OTLP evaluation encoding", () => {
  it.each([0, 1])("encodes integral judge and overall scores as doubleValue through toOtelSpans (score=%s)", (score) => {
    const result = event("result", "eval.case.finished", caseData({ score, judgeResults: [{ id: "integral", score, passed: score === 1 }] }));
    const evaluation = evaluationOf(toOtelSpans([result]));
    const root = rootOf(toOtelSpans([event("start", "run.started", { agentId: "fixture" })]));
    expect(evaluation.parentSpanId).toBe(root.spanId);
    expect(evaluation.traceId).toBe(root.traceId);
    expect(evaluations(evaluation)).toHaveLength(2);
    expect(attrs(resultOf(evaluation, "integral"))[SCORE]).toEqual({ doubleValue: score });
    expect(attrs(resultOf(evaluation, "case-one"))[SCORE]).toEqual({ doubleValue: score });
  });
});

describe("GenAI evaluation explanation opt-in", () => {
  it.each([undefined, "false", "TRUE", "True", "1", " true", "true "])("withholds judge reasons unless the content switch is exactly true (%s)", async (capture) => {
    const spans = await exportEvents("OTLP", fixture(), capture);
    const results = evaluations(evaluationOf(spans));
    expect(results).toHaveLength(3);
    for (const result of results) expect(attrs(result)[EXPLANATION]).toBeUndefined();
    expect(JSON.stringify(spans)).not.toContain("PRIVATE_JUDGE_REASON");
  });

  it("exports the judge reason only as an opted-in explanation", async () => {
    const spans = await exportEvents("OTLP", fixture(), "true");
    const evaluation = evaluationOf(spans);
    expect(evaluations(evaluation)).toHaveLength(3);
    expect(attrs(resultOf(evaluation, "exact"))[EXPLANATION]).toEqual({ stringValue: "PRIVATE_JUDGE_REASON" });
    expect(attrs(resultOf(evaluation, "quality"))[EXPLANATION]).toEqual({ stringValue: "PRIVATE_OTHER_REASON" });
    expect(attrs(resultOf(evaluation, "case-one"))[EXPLANATION]).toBeUndefined();
    for (const span of spans) {
      expect(attrs(span)[EXPLANATION]).toBeUndefined();
      for (const item of span.events ?? []) if (item.name !== EVENT) expect(attrs(item)[EXPLANATION]).toBeUndefined();
    }
  });

  it("redacts secret-shaped and JSON-key secrets before exporting an explanation", async () => {
    const secret = "sk" + "-test-" + "F".repeat(24);
    const reason = JSON.stringify({ password: "PRIVATE_PASSWORD", note: `visible ${secret}` });
    const spans = await exportEvents("OTLP", fixture(caseData({ judgeResults: [{ id: "redacted", passed: false, score: 0, reason }] })), "true");
    expect(evaluations(evaluationOf(spans))).toHaveLength(2);
    const value = attrs(resultOf(evaluationOf(spans), "redacted"))[EXPLANATION] as { stringValue: string };
    expect(value.stringValue).toContain("visible");
    expect(value.stringValue).toContain("[redacted]");
    expect(JSON.stringify(spans)).not.toContain(secret);
    expect(JSON.stringify(spans)).not.toContain("PRIVATE_PASSWORD");
  });

  it("omits an in-budget, deeply nested JSON explanation instead of exporting its password", async () => {
    const reason = `{"password":"violet river pebble","nested":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
    const spans = await exportEvents("OTLP", fixture(caseData({ judgeResults: [{ id: "nested", passed: false, score: 0, reason }] })), "true");
    const evaluation = evaluationOf(spans);
    expect(attrs(resultOf(evaluation, "nested"))[EXPLANATION]).toBeUndefined();
    expect(JSON.stringify(spans)).not.toContain("violet river pebble");
  });

  it("caps captured explanations at 16 KiB without splitting UTF-8", async () => {
    const reason = "界".repeat(20_000);
    const evaluation = evaluationOf(await exportEvents("OTLP", fixture(caseData({ judgeResults: [{ id: "long", passed: true, score: 1, reason }] })), "true"));
    expect(evaluations(evaluation)).toHaveLength(2);
    const value = attrs(resultOf(evaluation, "long"))[EXPLANATION] as { stringValue: string };
    expect(Buffer.byteLength(value.stringValue)).toBeLessThanOrEqual(16 * 1024);
    expect(value.stringValue).toContain("[truncated]");
    expect(value.stringValue).not.toContain("�");
  });

  it("keeps canonical result events content-free on a separate post-run evaluate span", () => {
    const events = [...fixture(), event("end", "run.finished", {}, "evaluated-run", 1)];
    const spans = toOpenTelemetryGenAISpans(events);
    const root = spans.find((span) => span.attributes["omega.run.id"] === "evaluated-run" && span.name.startsWith("invoke_agent "))!;
    const evaluation = spans.find((span) => span.name === "evaluate case-one")!;
    expect(evaluation.parentSpanId).toBe(root.spanId);
    expect(evaluation.startTime).toBe("2026-01-01T00:00:02.000Z");
    expect(evaluation.endTime).toBe(evaluation.startTime);
    expect(root.events!.filter((item) => item.name === EVENT)).toHaveLength(0);
    const results = evaluation.events!.filter((item) => item.name === EVENT);
    expect(results).toHaveLength(3);
    expect(results.find((item) => item.attributes?.[NAME] === "exact")?.attributes).toEqual({ [NAME]: "exact", [SCORE]: 1, [LABEL]: "pass" });
    expect(results.every((item) => item.timestamp === "2026-01-01T00:00:02.000Z")).toBe(true);
    expect(results.every((item) => !Object.hasOwn(item.attributes ?? {}, EXPLANATION))).toBe(true);
  });

  it("allowlists evaluation metadata and the separately gated explanation", () => {
    for (const key of [NAME, SCORE, LABEL, EXPLANATION]) expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), key).toBe(true);
  });
});
