import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OTEL_SERVICE_NAME,
  FileTraceSink,
  FutureAgiTraceExporter,
  toOpenTelemetryGenAIExport,
  toOpenTelemetryGenAISpans,
  traceEvent,
  type TraceEvent
} from "./index.js";

describe("trace persistence", () => {
  it("persists and reloads trace events", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-"));
    const filePath = path.join(dir, "trace.json");
    const sink = new FileTraceSink(filePath);
    await sink.record(traceEvent("trace_file", "run_file", "run.started", { agentId: "agent_file", sessionId: "session_file" }));
    await sink.record(traceEvent("trace_file", "run_file", "run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 }));

    const reloaded = new FileTraceSink(filePath);
    const events = await reloaded.list("trace_file");

    expect(events).toHaveLength(2);
    expect(events[0]?.kind).toBe("run.started");
    expect(events[1]?.kind).toBe("run.finished");
  });
});

describe("OpenTelemetry GenAI export", () => {
  it("maps Omega events to GenAI-style spans with model, tool, memory, and learning attributes", () => {
    const events = traceFixture();

    const exportPayload = toOpenTelemetryGenAIExport(events, { serviceName: "omega-test", serviceVersion: "test" });
    const root = exportPayload.spans.find((span) => span.name === "invoke_agent agent_trace");
    const model = exportPayload.spans.find((span) => span.name === "chat echo");
    const tool = exportPayload.spans.find((span) => span.name === "execute_tool crm_getCustomer");
    const memory = exportPayload.spans.find((span) => span.name === "memory.recalled");
    const learning = exportPayload.spans.find((span) => span.name === "learning.captured");

    expect(exportPayload.resource.attributes["service.name"]).toBe("omega-test");
    expect(root?.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(root?.status.code).toBe("OK");
    expect(model?.attributes["gen_ai.operation.name"]).toBe("chat");
    expect(model?.attributes["gen_ai.request.model"]).toBe("echo");
    expect(model?.attributes["omega.model.provider_id"]).toBe("router-primary");
    expect(model?.attributes["omega.model.required_modalities"]).toEqual(["text", "image"]);
    expect(model?.attributes["omega.model.router.id"]).toBe("router-primary");
    expect(model?.attributes["omega.model.selected_provider_id"]).toBe("vision-fallback");
    expect(model?.attributes["omega.model.route.attempt"]).toBe(2);
    expect(model?.attributes["omega.model.route.policy_id"]).toBe("prefer-high-quality");
    expect(model?.attributes["omega.model.route.candidate_provider_ids"]).toEqual(["text-only", "vision-fallback"]);
    expect(model?.attributes["omega.model.route.ranked_provider_ids"]).toEqual(["vision-fallback", "text-only"]);
    expect(model?.attributes["omega.model.route.fallback_failure_count"]).toBe(1);
    expect(model?.attributes["omega.model.route.fallback_failures"]).toEqual(["text-only: unavailable"]);
    expect(tool?.attributes["gen_ai.operation.name"]).toBe("execute_tool");
    expect(tool?.attributes["gen_ai.tool.name"]).toBe("crm_getCustomer");
    expect(tool?.attributes["omega.tool.risk"]).toBe("low");
    expect(tool?.attributes["omega.tool.provenance.kind"]).toBe("openapi");
    expect(tool?.events?.map((event) => event.name)).toEqual(["omega.tool.started", "omega.tool.finished"]);
    expect(memory?.attributes["omega.event.kind"]).toBe("memory.recalled");
    expect(learning?.attributes["omega.event.kind"]).toBe("learning.captured");
  });

  it("puts the provider's token counts on the model span as gen_ai.usage.*", () => {
    const traceId = "trace_usage";
    const runId = "run_usage";
    const spans = toOpenTelemetryGenAIExport([
      traceEvent(traceId, runId, "run.started", { agentId: "agent_usage" }),
      traceEvent(traceId, runId, "model.requested", { model: "echo", providerId: "echo", turn: 1 }),
      traceEvent(traceId, runId, "model.responded", {
        turn: 1,
        hasToolCalls: false,
        hasHandoff: false,
        usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 }
      }),
      traceEvent(traceId, runId, "run.finished", {})
    ]).spans;
    const model = spans.find((span) => span.name === "chat echo");
    expect(model?.attributes).toMatchObject({
      "gen_ai.usage.input_tokens": 11,
      "gen_ai.usage.output_tokens": 5,
      "gen_ai.usage.total_tokens": 16
    });
  });

  it("exports the trace to Future AGI as OTLP/HTTP JSON with the platform's headers and resource", async () => {
    let requestedUrl = "";
    let requestedBody = "";
    let headers = new Headers();
    const exporter = new FutureAgiTraceExporter({
      endpoint: "https://futureagi.example.test/tracer/v1/traces",
      apiKey: "test-api-key",
      secretKey: "test-secret-key",
      serviceName: "omega-test",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requestedUrl = String(url);
        requestedBody = String(init?.body ?? "");
        headers = new Headers(init?.headers);
        return new Response("{}", { status: 200 });
      }) as typeof fetch
    });

    await exporter.export(traceFixture());
    exporter.close();
    const parsed = JSON.parse(requestedBody) as {
      resourceSpans: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }; scopeSpans: Array<{ spans: unknown[] }> }>;
    };
    const resource = Object.fromEntries(parsed.resourceSpans[0]!.resource.attributes.map((entry) => [entry.key, entry.value.stringValue]));

    expect(requestedUrl).toBe("https://futureagi.example.test/tracer/v1/traces");
    expect(headers.get("x-api-key")).toBe("test-api-key");
    expect(headers.get("x-secret-key")).toBe("test-secret-key");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("content-type")).toBe("application/json");
    expect(resource).toMatchObject({ project_name: "omega-test", project_type: "observe" });
    expect(parsed.resourceSpans[0]!.scopeSpans[0]!.spans.length).toBeGreaterThan(3);
    expect(requestedBody).not.toContain("test-secret-key");
  });
});

describe("tool span pairing", () => {
  const at = (second: number): string => new Date(Date.UTC(2026, 9, 4, 0, 0, second)).toISOString();
  const event = (kind: TraceEvent["kind"], second: number, data: TraceEvent["data"]): TraceEvent => ({
    id: `evt_pair_${String(second)}`,
    traceId: "trace_pair",
    runId: "run_pair",
    kind,
    timestamp: at(second),
    data
  });

  it("ends each of two parallel calls of the same tool at its own call id's finish", () => {
    const spans = toOpenTelemetryGenAIExport([
      event("run.started", 1, { agentId: "reader" }),
      event("tool.started", 2, { name: "read_file", callId: "call_a" }),
      event("tool.started", 3, { name: "read_file", callId: "call_b" }),
      event("tool.finished", 4, { name: "read_file", callId: "call_b", ok: true }),
      event("tool.finished", 6, { name: "read_file", callId: "call_a", ok: false }),
      event("run.finished", 7, {})
    ]).spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
    const byCall = Object.fromEntries(spans.map((span) => [String(span.attributes["omega.tool.call_id"]), span]));
    expect(byCall.call_a).toMatchObject({ startTime: at(2), endTime: at(6), status: { code: "ERROR" } });
    expect(byCall.call_b).toMatchObject({ startTime: at(3), endTime: at(4), status: { code: "OK" } });
  });

  it("pairs by tool name when a finish carries no call id", () => {
    const [tool] = toOpenTelemetryGenAIExport([
      event("run.started", 1, { agentId: "reader" }),
      event("tool.started", 2, { name: "read_file", callId: "call_a" }),
      event("tool.finished", 5, { name: "read_file", ok: true })
    ]).spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
    expect(tool).toMatchObject({ endTime: at(5), status: { code: "OK" } });
  });
});

describe("partial traces", () => {
  it("flags a run's root span as partial when the trace has no end event, and only then", () => {
    const unfinished = toOpenTelemetryGenAIExport([
      traceEvent("trace_partial", "run_partial", "run.started", { agentId: "agent_partial", sessionId: "s1" }),
      traceEvent("trace_partial", "run_partial", "memory.recalled", { resultCount: 1 })
    ]).spans.find((span) => span.name === "invoke_agent agent_partial");
    expect(unfinished?.status.code).toBe("UNSET");
    expect(unfinished?.attributes["omega.trace.partial"]).toBe(true);

    const finished = toOpenTelemetryGenAIExport(traceFixture()).spans.find((span) => span.name === "invoke_agent agent_trace");
    expect(finished?.attributes["omega.trace.partial"]).toBeUndefined();

    const cancelled = toOpenTelemetryGenAIExport([
      traceEvent("trace_cancel", "run_cancel", "run.started", { agentId: "agent_cancel", sessionId: "s2" }),
      traceEvent("trace_cancel", "run_cancel", "run.cancelled", {})
    ]).spans.find((span) => span.name === "invoke_agent agent_cancel");
    expect(cancelled?.attributes["omega.trace.partial"]).toBeUndefined();
  });
});

describe("GenAI exports filter event data like the OTLP sink (cap:617)", () => {
  const recall = (): TraceEvent[] => [
    traceEvent("trace_pii", "run_pii", "run.started", { agentId: "agent_pii", sessionId: "s" }),
    traceEvent("trace_pii", "run_pii", "memory.recalled", { query: "my secret goal", count: 2 }),
    traceEvent("trace_pii", "run_pii", "tool.started", { name: "lookup", callId: "c1", args: { email: "a@b.c" } }),
    traceEvent("trace_pii", "run_pii", "tool.finished", { name: "lookup", callId: "c1", ok: true, result: "body" }),
    traceEvent("trace_pii", "run_pii", "run.finished", {})
  ];

  it("leaves the memory query and tool payloads out of the export by default", () => {
    const text = JSON.stringify(toOpenTelemetryGenAIExport(recall()));
    expect(text).not.toContain("my secret goal");
    expect(text).not.toContain("a@b.c");
    expect(text).not.toContain("\"body\"");
    const memory = toOpenTelemetryGenAIExport(recall()).spans.find((span) => span.name === "memory.recalled");
    expect(memory?.attributes.count).toBe(2);
    expect(memory?.attributes["omega.event.kind"]).toBe("memory.recalled");
  });

  it("keeps the structured span attributes it builds itself", () => {
    const exported = toOpenTelemetryGenAIExport(traceFixture());
    const model = exported.spans.find((span) => span.name === "chat echo");
    expect(model?.attributes["omega.model.route.fallback_failures"]).toEqual(["text-only: unavailable"]);
  });

  it("re-enables event data with an explicit allowlist or \"all\"", () => {
    const listed = toOpenTelemetryGenAIExport(recall(), { eventDataAllowlist: new Set(["query"]) });
    expect(listed.spans.find((span) => span.name === "memory.recalled")?.attributes.query).toBe("my secret goal");
    expect(JSON.stringify(toOpenTelemetryGenAIExport(recall(), { eventDataAllowlist: "all" }))).toContain("a@b.c");
  });

  it("FutureAgiTraceExporter sends span events as names only, and content only while captureContent is on", async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    for (const captureContent of [true, false]) {
      const exporter = new FutureAgiTraceExporter({ endpoint: "https://x.test/t", fetch: fetchImpl, captureContent });
      await exporter.export(recall());
      exporter.close();
    }
    const events = (JSON.parse(bodies[0]!) as { resourceSpans: { scopeSpans: { spans: { events?: { attributes: unknown[] }[] }[] }[] }[] })
      .resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans.flatMap((span) => span.events ?? [])));
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.attributes.length === 0)).toBe(true);
    // Content is on by default (OMEGA_FI_CAPTURE_CONTENT); captureContent: false keeps it out.
    expect(bodies[0]).toContain("my secret goal");
    expect(bodies[1]).toContain("memory.recalled");
    expect(bodies[1]).not.toContain("my secret goal");
  });

  it("toOpenTelemetryGenAISpans stays an unfiltered in-process transform", () => {
    expect(JSON.stringify(toOpenTelemetryGenAISpans(recall()))).toContain("my secret goal");
  });
});

describe("one default service.name across exporters (cap:614)", () => {
  it("uses DEFAULT_OTEL_SERVICE_NAME in toOpenTelemetryGenAIExport, as the OTLP sink does", () => {
    // FutureAgiTraceExporter reports a Future AGI project name instead (futureagi-exporter.test.ts).
    expect(toOpenTelemetryGenAIExport([]).resource.attributes["service.name"]).toBe(DEFAULT_OTEL_SERVICE_NAME);
  });
});

function traceFixture(): TraceEvent[] {
  const traceId = "trace_ot_trace";
  const runId = "run_ot_trace";
  return [
    traceEvent(traceId, runId, "run.started", { agentId: "agent_trace", sessionId: "session_trace" }),
    traceEvent(traceId, runId, "memory.recalled", { count: 1, memoryIds: ["mem_1"] }),
    traceEvent(traceId, runId, "model.requested", {
      model: "echo",
      providerId: "router-primary",
      turn: 0,
      requiredModalities: ["text", "image"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 0,
      hasToolCalls: true,
      hasHandoff: false,
      modelRouter: {
        routerId: "router-primary",
        providerId: "vision-fallback",
        policyId: "prefer-high-quality",
        candidateProviderIds: ["text-only", "vision-fallback"],
        rankedProviderIds: ["vision-fallback", "text-only"],
        attempt: 2,
        fallbackFailures: ["text-only: unavailable"]
      }
    }),
    traceEvent(traceId, runId, "tool.started", {
      name: "crm_getCustomer",
      callId: "call_1",
      annotations: {
        risk: "low",
        approval: { mode: "never" },
        provenance: {
          kind: "openapi",
          source: "CRM",
          operationId: "getCustomer",
          method: "GET",
          path: "/customers/{id}"
        }
      }
    }),
    traceEvent(traceId, runId, "tool.finished", { name: "crm_getCustomer", callId: "call_1", ok: true }),
    traceEvent(traceId, runId, "learning.captured", { learningItemId: "learn_1" }),
    traceEvent(traceId, runId, "run.finished", { toolResults: 1, learningItems: 1, memoriesWritten: 0 })
  ];
}
