import { describe, expect, it } from "vitest";
import { agent, createOmega, tool } from "./framework.js";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { JSON_TEXT_REDACTION_MAX_CHARS } from "./json-text-redaction.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { registerTraceEventDetailConsumer, withTraceEventDetail } from "./trace-detail.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan } from "./otel-export.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAISpans } from "./tracing.js";
import type { JsonObject, ToolProvenance, TraceEvent } from "./types.js";

// Attribute spellings checked against the GenAI semantic conventions registry:
// https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/registry/attributes/gen-ai.md
const AGENT_KEYS = ["gen_ai.agent.id", "gen_ai.agent.name", "gen_ai.agent.description"];
const TOOL_KEYS = ["gen_ai.tool.name", "gen_ai.tool.call.id", "gen_ai.tool.type", "gen_ai.tool.description"];
const NEW_KEYS = ["gen_ai.agent.name", "gen_ai.agent.description", "gen_ai.tool.call.id", "gen_ai.tool.type", "gen_ai.tool.description"];
type Format = "OTLP" | "Future AGI";
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
const rootOf = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("invoke_agent "))!;
const toolOf = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("execute_tool "))!;

function event(id: string, kind: TraceEvent["kind"], data: JsonObject = {}): TraceEvent {
  return { id, kind, data, runId: "run-agent-spans", traceId: "trace-agent-spans", timestamp: "2026-01-01T00:00:00.000Z" };
}

function recordedEvents(run: JsonObject = {}, started: JsonObject = {}, finished: JsonObject = {}): TraceEvent[] {
  return [event("start", "run.started", run), event("tool", "tool.started", started),
    event("tool-end", "tool.finished", { ok: true, ...finished }), event("end", "run.finished")];
}

async function exportEvents(format: Format, events: TraceEvent[]): Promise<OtlpSpan[]> {
  if (format === "Future AGI") return encodeFutureAgiTrace(events, { captureContent: false }).flatMap(({ body }) => spansOf(body));
  const bodies: string[] = [];
  const sink = new OtelEgressSink({
    endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); }
  });
  try {
    for (const entry of events) sink.record(entry);
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

async function runtimeEvents(options: { provenance?: ToolProvenance["kind"]; descriptions?: boolean } = {}): Promise<TraceEvent[]> {
  const trace = new InMemoryTraceSink();
  const lookup = tool({
    name: "lookup", description: options.descriptions === false ? "" : "Look up a fixture.", inputSchema: { query: "string" },
    ...(options.provenance === undefined ? {} : { annotations: { provenance: { kind: options.provenance } } }),
    execute: () => ({ answer: "PRIVATE-result-marker" })
  });
  const model = scriptedModel({ id: "fixture", turns: [
    { toolCalls: [{ id: "call-fixture-1", name: "lookup", arguments: { query: "PRIVATE-argument-marker" } }] }, "done"
  ] });
  const assistant = agent({
    id: "fixture-agent", name: "Fixture assistant", instructions: "PRIVATE-instructions-marker", model: model.id,
    ...(options.descriptions === false ? {} : { description: "Help with fixture lookups." }),
    tools: [lookup], memory: false
  });
  await createOmega({ providers: [model], agents: [assistant], trace }).run("PRIVATE-input-marker");
  // Persisted traces must work too: no dependency on the opt-in, process-local content side table.
  return JSON.parse(JSON.stringify(trace.events)) as TraceEvent[];
}

describe.each(["OTLP", "Future AGI"] as const)("GenAI agent and tool spans via %s", (format) => {
  it("exports the runtime agent id, name and description with an invoke_agent name", async () => {
    const spans = await exportEvents(format, await runtimeEvents());
    const root = rootOf(spans);
    expect(root.name).toBe("invoke_agent fixture-agent");
    expect(attrs(root)).toMatchObject({
      "gen_ai.operation.name": { stringValue: "invoke_agent" },
      "gen_ai.agent.id": { stringValue: "fixture-agent" },
      "gen_ai.agent.name": { stringValue: "Fixture assistant" },
      "gen_ai.agent.description": { stringValue: "Help with fixture lookups." }
    });
    expect(spans.some((span) => span.name.startsWith("create_agent"))).toBe(false);
  });

  it("exports the runtime tool name, call id, function type and description", async () => {
    const span = toolOf(await exportEvents(format, await runtimeEvents()));
    expect(span.name).toBe("execute_tool lookup");
    expect(attrs(span)).toMatchObject({
      "gen_ai.operation.name": { stringValue: "execute_tool" },
      "gen_ai.tool.name": { stringValue: "lookup" },
      "gen_ai.tool.call.id": { stringValue: "call-fixture-1" },
      "gen_ai.tool.type": { stringValue: "function" },
      "gen_ai.tool.description": { stringValue: "Look up a fixture." },
      "omega.tool.call_id": { stringValue: "call-fixture-1" }
    });
  });

  it.each(["mcp", "a2a", "openapi"] as const)("exports extension type from %s tool definition provenance", async (provenance) => {
    const span = toolOf(await exportEvents(format, await runtimeEvents({ provenance })));
    expect(attrs(span)["gen_ai.tool.type"]).toEqual({ stringValue: "extension" });
    expect(attrs(span)["omega.tool.provenance.kind"]).toEqual({ stringValue: provenance });
  });

  it("uses function type for local provenance without guessing from the tool name", async () => {
    const events = recordedEvents({ agentId: "fixture-agent" }, {
      name: "mcp_external_looking_name", callId: "call-local", annotations: { provenance: { kind: "local" } }
    }, { name: "mcp_external_looking_name", callId: "call-local" });
    expect(attrs(toolOf(await exportEvents(format, events)))["gen_ai.tool.type"]).toEqual({ stringValue: "function" });
  });

  it("CONTROL: omits absent identity and description attributes in historical events", async () => {
    const spans = await exportEvents(format, recordedEvents());
    expect(rootOf(spans).name).toBe("invoke_agent unknown");
    expect(toolOf(spans).name).toBe("execute_tool tool");
    for (const key of AGENT_KEYS) expect(Object.hasOwn(attrs(rootOf(spans)), key), key).toBe(false);
    for (const key of TOOL_KEYS.filter((key) => key !== "gen_ai.tool.type")) {
      expect(Object.hasOwn(attrs(toolOf(spans)), key), key).toBe(false);
    }
    const legacy = rootOf(await exportEvents(format, recordedEvents({ agentId: "legacy-agent" })));
    expect(legacy.name).toBe("invoke_agent legacy-agent");
    expect(attrs(legacy)["gen_ai.agent.id"]).toEqual({ stringValue: "legacy-agent" });
  });

  it("CONTROL: preserves own string agent ids without token filtering", async () => {
    for (const agentId of ["desk", "legacy/agent with spaces", "a".repeat(160), ""]) {
      const events = recordedEvents({ agentId, agentName: "Desk" });
      const canonical = toOpenTelemetryGenAISpans(events)[0]!;
      expect(canonical.name).toBe(`invoke_agent ${agentId}`);
      expect(canonical.attributes["gen_ai.agent.id"]).toBe(agentId);
      const root = rootOf(await exportEvents(format, events));
      expect(root.name).toBe(`invoke_agent ${agentId}`);
      expect(attrs(root)["gen_ai.agent.id"]).toEqual({ stringValue: agentId });
      expect(attrs(root)["gen_ai.agent.name"]).toEqual({ stringValue: "Desk" });
    }
    const data = Object.create({ agentId: "inherited-agent" }) as JsonObject;
    const canonical = toOpenTelemetryGenAISpans(recordedEvents(data))[0]!;
    expect(canonical.name).toBe("invoke_agent unknown");
    expect(Object.hasOwn(canonical.attributes, "gen_ai.agent.id")).toBe(false);
  });

  it("CONTROL: omits missing spec descriptions rather than exporting instructions or empty strings", async () => {
    const spans = await exportEvents(format, await runtimeEvents({ descriptions: false }));
    expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.description")).toBe(false);
    expect(JSON.stringify(spans)).not.toContain("PRIVATE-instructions-marker");
  });

  it("CONTROL: omits empty and non-string recorded metadata", async () => {
    for (const value of ["", "   ", null, 42, {}, []]) {
      const events = recordedEvents({ agentName: value, agentDescription: value }, { toolDescription: value });
      const spans = await exportEvents(format, events);
      expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.name")).toBe(false);
      expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.description")).toBe(false);
      expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.description")).toBe(false);
    }
  });

  it("redacts description secrets before applying the 1024-character bound", async () => {
    const secret = "sk" + "-test-" + "F".repeat(32);
    for (const [description, expected] of [
      [`Use ${secret} for fixtures.`, "Use [redacted] for fixtures."],
      ["x".repeat(1024), "x".repeat(1024)],
      ["x".repeat(1300), "x".repeat(1024)],
      [`${"x".repeat(1010)} ${secret}`, `${"x".repeat(1010)} [redacted]`]
    ]) {
      const events = recordedEvents({ agentId: "fixture", agentDescription: description! },
        { name: "lookup", callId: "call-description", toolDescription: description! }, { name: "lookup", callId: "call-description" });
      // Assert on the canonical mapper as well as the wire boundary.
      const canonical = toOpenTelemetryGenAISpans(events);
      expect(canonical[0]!.attributes["gen_ai.agent.description"]).toBe(expected);
      expect(canonical[1]!.attributes["gen_ai.tool.description"]).toBe(expected);
      const spans = await exportEvents(format, events);
      expect(attrs(rootOf(spans))["gen_ai.agent.description"]).toEqual({ stringValue: expected });
      expect(attrs(toolOf(spans))["gen_ai.tool.description"]).toEqual({ stringValue: expected });
      expect(expected!.length).toBeLessThanOrEqual(1024);
      expect(JSON.stringify(spans)).not.toContain(secret);
    }
  });

  it("redacts JSON secret fields in both descriptions", async () => {
    const description = JSON.stringify({ password: "private phrase for fixture", purpose: "lookup" });
    const events = recordedEvents({ agentDescription: description }, { toolDescription: description });
    const spans = await exportEvents(format, events);
    const expected = { stringValue: JSON.stringify({ password: "[redacted]", purpose: "lookup" }) };
    expect(attrs(rootOf(spans))["gen_ai.agent.description"]).toEqual(expected);
    expect(attrs(toolOf(spans))["gen_ai.tool.description"]).toEqual(expected);
    expect(JSON.stringify(spans)).not.toContain("private phrase for fixture");
  });

  it("CONTROL: omits oversized JSON descriptions without exporting their password prefix", async () => {
    const password = "private phrase for oversized fixture";
    const description = JSON.stringify({ password, padding: "x".repeat(JSON_TEXT_REDACTION_MAX_CHARS) });
    const events = recordedEvents({ agentDescription: description }, { toolDescription: description });
    const canonical = toOpenTelemetryGenAISpans(events);
    expect(Object.hasOwn(canonical[0]!.attributes, "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(canonical[1]!.attributes, "gen_ai.tool.description")).toBe(false);
    const spans = await exportEvents(format, events);
    expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.description")).toBe(false);
    expect(JSON.stringify(spans)).not.toContain(password);
    if (format === "Future AGI") {
      const release = registerTraceEventDetailConsumer();
      try {
        withTraceEventDetail(events[1]!, () => ({ toolDescription: description }));
        const detailed = encodeFutureAgiTrace(events, { captureContent: true }).flatMap(({ body }) => spansOf(body));
        expect(Object.hasOwn(attrs(toolOf(detailed)), "tool.description")).toBe(false);
        expect(JSON.stringify(detailed)).not.toContain(password);
      } finally { release(); }
    }
  });

  it("CONTROL: omits JSON descriptions that exceed the budget after free-text redaction", async () => {
    const password = "private phrase for expanded fixture";
    const description = JSON.stringify({ password, padding: "token=a ".repeat(20_000) });
    expect(description.length).toBeLessThanOrEqual(JSON_TEXT_REDACTION_MAX_CHARS);
    expect(redactSecretsInText(description).length).toBeGreaterThan(JSON_TEXT_REDACTION_MAX_CHARS);
    const events = recordedEvents({ agentDescription: description }, { toolDescription: description });
    const canonical = toOpenTelemetryGenAISpans(events);
    expect(Object.hasOwn(canonical[0]!.attributes, "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(canonical[1]!.attributes, "gen_ai.tool.description")).toBe(false);
    const spans = await exportEvents(format, events);
    expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.description")).toBe(false);
    expect(JSON.stringify(spans)).not.toContain(password);
    if (format === "Future AGI") {
      const release = registerTraceEventDetailConsumer();
      try {
        withTraceEventDetail(events[1]!, () => ({ toolDescription: description }));
        const detailed = encodeFutureAgiTrace(events, { captureContent: true }).flatMap(({ body }) => spansOf(body));
        expect(Object.hasOwn(attrs(toolOf(detailed)), "tool.description")).toBe(false);
        expect(JSON.stringify(detailed)).not.toContain(password);
      } finally { release(); }
    }
  });

  it("CONTROL: preserves id-based span names while redacting and bounding agent name attributes", async () => {
    const secret = "sk" + "-test-" + "G".repeat(32);
    for (const [name, expected] of [
      [`Fixture ${secret}`, "Fixture [redacted]"],
      ["x".repeat(10_000), "x".repeat(128)],
      [`${"x".repeat(120)} ${secret}`, `${"x".repeat(120)} [redacted]`.slice(0, 128)]
    ] as const) {
      const spans = await exportEvents(format, recordedEvents({ agentId: "fixture", agentName: name }));
      expect(rootOf(spans).name).toBe("invoke_agent fixture");
      expect(attrs(rootOf(spans))["gen_ai.agent.name"]).toEqual({ stringValue: expected });
      expect(expected.length).toBeLessThanOrEqual(128);
      expect(JSON.stringify(spans)).not.toContain(secret);
      expect(JSON.stringify(spans)).not.toContain("x".repeat(129));
    }
  });

  it("CONTROL: detail metadata cannot restore a raw agent name", async () => {
    const secret = "sk" + "-test-" + "H".repeat(32);
    const release = registerTraceEventDetailConsumer();
    try {
      for (const name of [`Fixture ${secret}`, "x".repeat(10_000), "x".repeat(JSON_TEXT_REDACTION_MAX_CHARS + 1)]) {
        const events = recordedEvents({ agentId: "fixture", agentName: name });
        withTraceEventDetail(events[0]!, () => ({ agentName: name }));
        const spans = await exportEvents(format, events);
        const expected = name.length > JSON_TEXT_REDACTION_MAX_CHARS ? undefined : name.startsWith("Fixture") ? "Fixture [redacted]" : "x".repeat(128);
        expect(rootOf(spans).name).toBe("invoke_agent fixture");
        expect(attrs(rootOf(spans))["gen_ai.agent.name"]).toEqual(expected === undefined ? undefined : { stringValue: expected });
        expect(JSON.stringify(spans)).not.toContain(secret);
        expect(JSON.stringify(spans)).not.toContain("x".repeat(129));
        if (format === "Future AGI") {
          const body = encodeFutureAgiTrace(events, { captureContent: false }).map((entry) => entry.body).join("");
          expect(body).not.toContain(secret);
          expect(body).not.toContain("x".repeat(129));
        }
      }
      const events = recordedEvents({ agentId: "fixture", agentName: "Canonical name" });
      withTraceEventDetail(events[0]!, () => ({ agentName: `Other ${secret}` }));
      expect(attrs(rootOf(await exportEvents(format, events)))["gen_ai.agent.name"]).toEqual({ stringValue: "Canonical name" });
    } finally { release(); }
  });

  it.each(["value", "getter"] as const)("CONTROL: ignores Object.prototype metadata %s pollution", async (mode) => {
    const keys = ["agentName", "agentDescription", "toolDescription"];
    const saved = keys.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    const events = recordedEvents();
    const release = registerTraceEventDetailConsumer();
    withTraceEventDetail(events[0]!, () => ({}));
    withTraceEventDetail(events[1]!, () => ({}));
    let reads = 0;
    let spans: OtlpSpan[] = [];
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, {
        configurable: true,
        ...(mode === "value" ? { value: "INHERITED-metadata", writable: true } : { get: () => { reads++; return "INHERITED-metadata"; } })
      });
      spans = await exportEvents(format, events);
      if (format === "Future AGI") spans.push(...encodeFutureAgiTrace(events, { captureContent: true }).flatMap(({ body }) => spansOf(body)));
    } finally {
      keys.forEach((key, index) => {
        const descriptor = saved[index];
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
        else Object.defineProperty(Object.prototype, key, descriptor);
      });
      release();
    }
    expect(reads).toBe(0);
    expect(rootOf(spans).name).toBe("invoke_agent unknown");
    expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.name")).toBe(false);
    expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.description")).toBe(false);
    expect(attrs(toolOf(spans))["gen_ai.tool.type"]).toEqual({ stringValue: "function" });
    expect(JSON.stringify(spans)).not.toContain("INHERITED-");
  });

  it("CONTROL: ignores inherited provenance at every event metadata level", async () => {
    for (const field of ["annotations", "provenance", "kind"]) {
      let reads = 0;
      const value = field === "annotations" ? { provenance: { kind: "mcp" } } : field === "provenance" ? { kind: "mcp" } : "mcp";
      const prototype = Object.defineProperty({}, field, { get: () => { reads++; return value; } });
      const inherited = Object.create(prototype) as JsonObject;
      const metadata = field === "annotations" ? inherited : field === "provenance" ? { annotations: inherited } : { annotations: { provenance: inherited } };
      const spans = await exportEvents(format, recordedEvents({}, metadata, metadata));
      expect(attrs(toolOf(spans))["gen_ai.tool.type"], field).toEqual({ stringValue: "function" });
      expect(Object.hasOwn(attrs(toolOf(spans)), "omega.tool.provenance.kind"), field).toBe(false);
      expect(reads, field).toBe(0);
    }
  });

  it.each(["annotations", "provenance", "kind"] as const)("CONTROL: ignores inherited spec descriptions and %s fields when recording runtime events", async (field) => {
    const trace = new InMemoryTraceSink();
    const lookup = tool({ name: "lookup", description: "", inputSchema: {}, execute: () => "done" });
    const model = scriptedModel({ id: "fixture", turns: [
      { toolCalls: [{ id: "call-inherited", name: "lookup", arguments: {} }] }, "done"
    ] });
    const assistant = agent({ id: "fixture-agent", name: "Fixture assistant", instructions: "Fixture.", model: model.id, tools: [lookup], memory: false });
    const app = createOmega({ providers: [model], agents: [assistant], trace });
    Reflect.deleteProperty(lookup, "description");
    Object.setPrototypeOf(lookup, { description: "INHERITED-tool-description",
      ...(field === "annotations" ? { annotations: { provenance: { kind: "mcp" } } } : {}) });
    Object.setPrototypeOf(assistant.spec, { description: "INHERITED-agent-description" });
    if (field !== "annotations") Object.defineProperty(lookup, "annotations", {
      value: field === "provenance" ? Object.create({ provenance: { kind: "mcp" } }) : { provenance: Object.create({ kind: "mcp" }) }
    });
    await app.runtime.run(assistant.spec, { input: "Fixture." });
    const events = JSON.parse(JSON.stringify(trace.events)) as TraceEvent[];
    expect(Object.hasOwn(events.find((entry) => entry.kind === "run.started")!.data, "agentDescription")).toBe(false);
    expect(Object.hasOwn(events.find((entry) => entry.kind === "tool.started")!.data, "toolDescription")).toBe(false);
    const spans = await exportEvents(format, events);
    expect(rootOf(spans).name).toBe("invoke_agent fixture-agent");
    expect(Object.hasOwn(attrs(rootOf(spans)), "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(attrs(toolOf(spans)), "gen_ai.tool.description")).toBe(false);
    expect(attrs(toolOf(spans))["gen_ai.tool.type"]).toEqual({ stringValue: "function" });
    expect(JSON.stringify(spans)).not.toContain("INHERITED-");
  });

  it("CONTROL: never promotes tool arguments or results into span or event attributes", async () => {
    const events = recordedEvents({ agentId: "fixture" }, {
      name: "lookup", callId: "call-content", arguments: { query: "PRIVATE-argument-marker" },
      "gen_ai.tool.call.arguments": "PRIVATE-injected-argument-marker"
    }, {
      name: "lookup", callId: "call-content", result: "PRIVATE-result-marker",
      "gen_ai.tool.call.result": "PRIVATE-injected-result-marker"
    });
    for (const fixture of [events, await runtimeEvents()]) {
      const spans = await exportEvents(format, fixture);
      for (const span of spans) for (const key of ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "arguments", "result"]) {
        expect(Object.hasOwn(attrs(span), key), key).toBe(false);
      }
      expect(JSON.stringify(spans)).not.toContain("PRIVATE-");
    }
  });

  it("CONTROL: does not copy unvalidated semantic metadata from event payloads", async () => {
    const payload = Object.fromEntries(NEW_KEYS.map((key) => [key, `PRIVATE-payload-${key}`]));
    const events = recordedEvents({ agentId: "fixture", ...payload }, { name: "lookup", ...payload });
    events.splice(2, 0, event("point", "memory.recalled", payload));
    const spans = await exportEvents(format, events);
    expect(JSON.stringify(spans)).not.toContain("PRIVATE-payload-");
  });
});

it.each([false, true])("CONTROL: Future AGI redacts supplied description secrets before truncation with captureContent=%s", (captureContent) => {
  const secret = "violet river pebble";
  for (const [description, expected] of [
    [`Use ${secret} for fixtures.`, "Use [redacted] for fixtures."],
    [`${"x".repeat(1010)} ${secret} for fixtures.`, `${"x".repeat(1010)} [redacted] for fixtures.`.slice(0, 1024)]
  ] as const) {
    const events = recordedEvents({ agentId: "fixture", agentDescription: description },
      { name: "lookup", callId: "call-supplied-secret", toolDescription: description });
    const spans = encodeFutureAgiTrace(events, { captureContent, secretValues: [secret] }).flatMap(({ body }) => spansOf(body));
    expect(attrs(rootOf(spans))["gen_ai.agent.description"]).toEqual({ stringValue: expected });
    expect(attrs(toolOf(spans))["gen_ai.tool.description"]).toEqual({ stringValue: expected });
    expect(JSON.stringify(spans)).not.toContain(secret);
    expect(events[0]!.data.agentDescription).toBe(description);
    expect(events[1]!.data.toolDescription).toBe(description);
  }
});

it("allows all seven GenAI agent and tool metadata attributes through egress", () => {
  for (const key of [...AGENT_KEYS, ...TOOL_KEYS]) expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), key).toBe(true);
});

it("CONTROL: Future AGI legacy tool.description redacts a supplied secret that crosses the 1024-character bound", () => {
  const secret = "violet river pebble";
  const description = `${"x".repeat(1010)} ${secret} for fixtures.`;
  const events = recordedEvents({ agentId: "fixture" }, { name: "lookup", callId: "call-legacy-secret" });
  const release = registerTraceEventDetailConsumer();
  try {
    withTraceEventDetail(events[1]!, () => ({ toolDescription: description }));
    const spans = encodeFutureAgiTrace(events, { captureContent: true, secretValues: [secret] }).flatMap(({ body }) => spansOf(body));
    const legacy = attrs(toolOf(spans))["tool.description"] as { stringValue?: string } | undefined;
    expect(legacy?.stringValue).toBeDefined();
    for (const prefix of ["violet", "violet river", secret]) expect(legacy!.stringValue).not.toContain(prefix);
  } finally { release(); }
});

describe.each(["OTLP", "Future AGI"] as const)("deeply nested JSON descriptions via %s", (format) => {
  it("CONTROL: an in-budget, deeply nested JSON description fails closed instead of exporting its password", async () => {
    const password = "private phrase for nested fixture";
    const description = `{"password":"${password}","nested":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
    expect(description.length).toBeLessThanOrEqual(JSON_TEXT_REDACTION_MAX_CHARS);
    const events = recordedEvents({ agentDescription: description }, { toolDescription: description });
    const canonical = toOpenTelemetryGenAISpans(events);
    expect(Object.hasOwn(canonical[0]!.attributes, "gen_ai.agent.description")).toBe(false);
    expect(Object.hasOwn(canonical[1]!.attributes, "gen_ai.tool.description")).toBe(false);
    const spans = await exportEvents(format, events);
    expect(JSON.stringify(spans)).not.toContain(password);
    if (format === "Future AGI") {
      const release = registerTraceEventDetailConsumer();
      try {
        withTraceEventDetail(events[1]!, () => ({ toolDescription: description }));
        const detailed = encodeFutureAgiTrace(events, { captureContent: true }).flatMap(({ body }) => spansOf(body));
        expect(Object.hasOwn(attrs(toolOf(detailed)), "tool.description")).toBe(false);
        expect(JSON.stringify(detailed)).not.toContain(password);
      } finally { release(); }
    }
  });

  it("CONTROL: a shallow JSON description with a password field is still exported redacted", async () => {
    const password = "private phrase for shallow fixture";
    const description = JSON.stringify({ password, use: "fixtures", nested: [[[1]]] });
    const spans = await exportEvents(format, recordedEvents({ agentDescription: description }, { toolDescription: description }));
    expect(attrs(rootOf(spans))["gen_ai.agent.description"]).toBeDefined();
    expect(JSON.stringify(spans)).not.toContain(password);
  });
});

it("CONTROL: Future AGI legacy tool.description redacts a JSON password in a description longer than the content scan window", () => {
  const password = "private phrase for long legacy fixture";
  const description = JSON.stringify({ password, padding: "x".repeat(25_000) });
  const events = recordedEvents({ agentId: "fixture" }, { name: "lookup", callId: "call-long-legacy" });
  const release = registerTraceEventDetailConsumer();
  try {
    withTraceEventDetail(events[1]!, () => ({ toolDescription: description }));
    const spans = encodeFutureAgiTrace(events, { captureContent: true }).flatMap(({ body }) => spansOf(body));
    expect(attrs(toolOf(spans))["tool.description"]).toBeDefined();
    expect(JSON.stringify(spans)).not.toContain(password);
  } finally { release(); }
});
