import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OtelEgressSink, toOtlpWireId } from "./otel-egress.js";
import { toOtelSpans, type OtlpSpan } from "./otel-export.js";
import { traceRunSpanId } from "./otel-genai-spans.js";
import { InMemoryTraceSink, toOpenTelemetryGenAISpans } from "./tracing.js";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, TraceEvent } from "./types.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";
const STATE = "rojo=1,congo=2";
const remote = { traceId: TRACE, spanId: PARENT, sampled: true, traceState: STATE };
// Structural types let these frozen tests collect on the unchanged base.
type Span = OtlpSpan & { readonly traceState?: string };
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));

function event(id: string, kind: TraceEvent["kind"], data: JsonObject = {}, runId = "a", traceId = TRACE): TraceEvent {
  return { id, kind, data, runId, traceId, timestamp: "2026-01-01T00:00:00.000Z" };
}

function agentEvents(withParent = true): TraceEvent[] {
  const traceId = withParent ? TRACE : "trace_legacy";
  return [
    event("start", "run.started", { agentId: "fixture", ...(withParent ? { traceParent: remote } : {}) }, "a", traceId),
    event("model", "model.requested", { model: "echo", turn: 0 }, "a", traceId),
    event("answer", "model.responded", { turn: 0 }, "a", traceId),
    event("end", "run.finished", {}, "a", traceId)
  ];
}

function capture() {
  const bodies: string[] = [];
  const sink = new OtelEgressSink({
    endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); }
  });
  return { sink, bodies };
}

describe("inbound W3C trace parenting", () => {
  it("passes valid W3C trace and span ids through without hashing", () => {
    expect(toOtlpWireId(TRACE, 32)).toBe(TRACE);
    expect(toOtlpWireId(PARENT, 16)).toBe(PARENT);
  });

  it("CONTROL: retains legacy hashing for internal and invalid wire ids", () => {
    for (const [id, length] of [["trace_legacy", 32], ["span_e40c292c", 16], ["0".repeat(32), 32],
      ["0".repeat(16), 16], [TRACE.toUpperCase(), 32], ["abcd", 16]] as const) {
      expect(toOtlpWireId(id, length)).toBe(createHash("sha256").update(id).digest("hex").slice(0, length));
    }
  });

  it("maps a remote agent root while preserving its local child linkage", () => {
    const canonical = toOpenTelemetryGenAISpans(agentEvents());
    const root = canonical.find((span) => span.name === "invoke_agent fixture");
    expect(root).toMatchObject({ traceId: TRACE, parentSpanId: PARENT, traceState: STATE });
    expect(canonical.find((span) => span.name === "chat echo")?.parentSpanId).toBe(root?.spanId);
    const encoded: Span[] = toOtelSpans(agentEvents());
    expect(encoded).toHaveLength(2);
    expect(encoded.every((span) => span.traceId === TRACE && span.traceState === STATE)).toBe(true);
    expect(encoded.find((span) => span.name === "invoke_agent fixture")?.parentSpanId).toBe(PARENT);
  });

  it("parents a tool-only workflow's top span to the caller and its other spans to that top span", () => {
    const events = [
      event("start", "workflow.started", { workflowId: "fixture", traceParent: remote }),
      event("tool", "tool.started", { name: "fixture", callId: "c" }),
      event("done", "tool.finished", { name: "fixture", callId: "c", ok: true }),
      event("checkpoint", "workflow.checkpointed"), event("end", "workflow.finished")
    ];
    const spans: Span[] = toOtelSpans(events);
    expect(spans.map((span) => span.name)).toEqual(["invoke_workflow fixture", "execute_tool fixture", "workflow.checkpointed"]);
    for (const span of spans) expect(span).toMatchObject({ traceId: TRACE, parentSpanId: span === spans[0] ? PARENT : spans[0]!.spanId, traceState: STATE });
  });

  it("CONTROL: pins the parentless agent mapping when no remote context exists", () => {
    const spans: Span[] = toOtelSpans(agentEvents(false));
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({ traceId: "trace_legacy", spanId: "span_e40c292c", name: "invoke_agent fixture", kind: 1 });
    expect(spans[0]).not.toHaveProperty("parentSpanId");
    expect(spans[1]?.parentSpanId).toBe("span_e40c292c");
    for (const span of spans) expect(span).not.toHaveProperty("traceState");
  });

  it("carries the caller context and sampled flag through app workflow and agent runtime", async () => {
    const trace = new InMemoryTraceSink();
    const model = functionModel({ id: "fixture", respond: () => "done" });
    const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    const workflow = defineWorkflow({ id: "fixture", name: "Fixture", steps: [inputStep("input"), agentStep("agent", assistant), outputStep("final")] });
    const app = createOmega({ providers: [model], trace });
    const options = { sessionId: "fixture", traceParent: { ...remote, sampled: false } };
    const run = await app.runWorkflow(workflow, "hello", options);
    expect(run.status).toBe("succeeded");
    expect(run.traceId).toBe(TRACE);
    const starts = trace.events.filter((entry) => entry.kind === "workflow.started" || entry.kind === "run.started");
    expect(starts).toHaveLength(2);
    // The agent step's parent is the workflow run's own span, in the caller's trace and with its flags.
    expect(starts[0]).toMatchObject({ kind: "workflow.started", traceId: TRACE, data: { traceParent: options.traceParent } });
    expect(starts[1]).toMatchObject({ kind: "run.started", traceId: TRACE, data: { traceParent: { ...options.traceParent, spanId: toOtlpWireId(traceRunSpanId(run.id), 16) } } });
    expect(trace.events.every((entry) => entry.traceId === TRACE)).toBe(true);
  });

  it.each(["options", "input", "options override input"] as const)("app.run forwards traceParent from %s to the wire", async (source) => {
    const { sink, bodies } = capture();
    try {
      const model = functionModel({ id: "fixture", respond: () => "done" });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
      const app = createOmega({ providers: [model], agents: [assistant], trace: sink });
      const other = { traceId: "11111111111111111111111111111111", spanId: "2222222222222222", sampled: false, traceState: "other=1" };
      const input = source === "options" ? "hello" : { input: "hello", traceParent: source === "input" ? remote : other };
      const run = await app.run(input, source === "input" ? {} : { traceParent: remote });
      expect(run.content).toBe("done");
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.every((span) => span.traceId === TRACE && span.traceState === STATE)).toBe(true);
      const root = spans.find((span) => span.name === "invoke_agent fixture")!;
      expect(root).toMatchObject({ parentSpanId: PARENT });
      expect(spans.find((span) => span.name === "chat fixture")?.parentSpanId).toBe(root.spanId);
    } finally { sink.close(); }
  });

  it("PPOLL: a traceParent only Object.prototype holds is no caller context for app.run or a workflow", async () => {
    const { sink, bodies } = capture();
    const proto = Object.prototype as { traceParent?: unknown };
    try {
      const model = functionModel({ id: "fixture", respond: () => "done" });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
      const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep("input"), agentStep("agent", assistant), outputStep("final")] });
      const workflow = defineWorkflow({ id: "parent", name: "Parent", steps: [inputStep("input"), subworkflowStep("child", child), outputStep("final")] });
      const app = createOmega({ providers: [model], agents: [assistant], trace: sink });
      Object.defineProperty(Object.prototype, "traceParent", { value: remote, configurable: true, writable: true, enumerable: false });
      expect((await app.run("hello")).content).toBe("done");
      expect((await app.run("hello", { sessionId: "polluted" })).content).toBe("done");
      expect((await app.runWorkflow(workflow, "hello")).status).toBe("succeeded");
      delete proto.traceParent;
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) {
        expect(span.traceId).not.toBe(TRACE); expect(span.parentSpanId).not.toBe(PARENT); expect(span).not.toHaveProperty("traceState");
      }
    } finally { delete proto.traceParent; sink.close(); }
  });

  // app.run reads its second argument by shape: an object with `input` is a RunInput, an object without
  // it is options. A legal input value is a string, content parts or a RunInput, so { traceParent } can
  // only be options. These pin both readings of the two-argument call.
  it("COLLISION: app.run(agentId, RunInput with traceParent) runs that agent in the caller trace", async () => {
    const { sink, bodies } = capture();
    try {
      const model = functionModel({ id: "fixture", respond: () => "done" });
      const first = agent({ id: "first", name: "First", model: model.id, instructions: "Answer.", memory: false });
      const second = agent({ id: "second", name: "Second", model: model.id, instructions: "Answer.", memory: false });
      const app = createOmega({ providers: [model], agents: [first, second], trace: sink });
      const run = await app.run("second", { input: "hello", traceParent: remote });
      expect(run.content).toBe("done");
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans.find((span) => span.name === "invoke_agent second")).toMatchObject({ traceId: TRACE, parentSpanId: PARENT });
      expect(spans.some((span) => span.name === "invoke_agent first")).toBe(false);
    } finally { sink.close(); }
  });

  it("COLLISION: app.run(text, { traceParent }) reads the object as options, not as an agent id and input", async () => {
    const { sink, bodies } = capture();
    try {
      const model = functionModel({ id: "fixture", respond: () => "done" });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
      const app = createOmega({ providers: [model], agents: [assistant], trace: sink });
      const run = await app.run("fixture", { traceParent: remote });
      expect(run.content).toBe("done");
      await sink.flush();
      expect(bodies.flatMap(spansOf).find((span) => span.name === "invoke_agent fixture")).toMatchObject({ traceId: TRACE, parentSpanId: PARENT });
    } finally { sink.close(); }
  });

  it("exports nested workflow and map spans in the caller trace with only top spans remotely parented", async () => {
    const { sink, bodies } = capture();
    try {
      const model = functionModel({ id: "fixture", respond: () => "done" });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
      const child = defineWorkflow({ id: "child", name: "Child", steps: [
        inputStep("input"), agentStep("agent", assistant), outputStep("final")
      ] });
      const workflow = defineWorkflow({ id: "outer", name: "Outer", steps: [
        inputStep("input"), subworkflowStep("nested", child),
        mapStep("mapped", child, { inputFrom: "input.items", maxConcurrency: 2 }), outputStep("final")
      ] });
      const run = await createOmega({ providers: [model], trace: sink }).runWorkflow(workflow, { items: ["one", "two"] }, { traceParent: remote });
      expect(run.status).toBe("succeeded");
      expect(run.steps.find((step) => step.nodeId === "nested")?.childRuns).toHaveLength(1);
      expect(run.steps.find((step) => step.nodeId === "mapped")?.childRuns).toHaveLength(2);
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      const roots = spans.filter((span) => span.name === "invoke_agent fixture");
      const chats = spans.filter((span) => span.name === "chat fixture");
      expect(roots).toHaveLength(3);
      expect(chats).toHaveLength(3);
      expect(spans.every((span) => span.traceId === TRACE && span.traceState === STATE)).toBe(true);
      const localIds = new Set(spans.map((span) => span.spanId));
      const rootIds = new Set(roots.map((span) => span.spanId));
      for (const span of spans) {
        if (span.parentSpanId === undefined || !localIds.has(span.parentSpanId)) expect(span.parentSpanId).toBe(PARENT);
      }
      const workflows = new Map(spans.filter((span) => span.name.startsWith("invoke_workflow")).map((span) => [span.spanId, span]));
      expect([...workflows.values()].filter((span) => span.parentSpanId === PARENT).map((span) => span.name)).toEqual(["invoke_workflow outer"]);
      for (const root of roots) expect(workflows.get(root.parentSpanId!)?.name).toBe("invoke_workflow child");
      for (const chat of chats) {
        expect(chat.parentSpanId).not.toBe(PARENT);
        expect(rootIds.has(chat.parentSpanId!)).toBe(true);
      }
    } finally { sink.close(); }
  });

  it("posts exact caller ids and tracestate in OTLP JSON", async () => {
    const { sink, bodies } = capture();
    try {
      for (const entry of agentEvents()) sink.record(entry);
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans).toHaveLength(2);
      expect(spans.every((span) => span.traceId === TRACE && span.traceState === STATE)).toBe(true);
      const root = spans.find((span) => span.name === "invoke_agent fixture");
      expect(root?.parentSpanId).toBe(PARENT);
      expect(root?.spanId).toBe(createHash("sha256").update("span_e40c292c").digest("hex").slice(0, 16));
      expect(spans.find((span) => span.name === "chat echo")?.parentSpanId).toBe(root?.spanId);
    } finally { sink.close(); }
  });

  it("keeps a remote workflow context until its agent and later workflow spans finish", async () => {
    const { sink, bodies } = capture();
    try {
      sink.record(event("workflow", "workflow.started", { workflowId: "fixture", traceParent: remote }, "w"));
      for (const entry of agentEvents()) sink.record(entry);
      // The child agent ending must not flush away the still-running workflow's parent context.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(bodies).toHaveLength(0);
      sink.record(event("checkpoint", "workflow.checkpointed", {}, "w"));
      sink.record(event("finished", "workflow.finished", {}, "w"));
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      const top = spans.find((span) => span.name === "invoke_workflow fixture");
      expect(top).toMatchObject({ traceId: TRACE, parentSpanId: PARENT, traceState: STATE });
      expect(spans.find((span) => span.name === "workflow.checkpointed"))
        .toMatchObject({ traceId: TRACE, parentSpanId: top!.spanId, traceState: STATE });
      expect(spans.find((span) => span.name === "invoke_agent fixture")?.parentSpanId).toBe(PARENT);
    } finally { sink.close(); }
  });
});
