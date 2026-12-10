import { describe, expect, it } from "vitest";
import { toOpenTelemetryGenAISpans } from "./otel-genai-spans.js";
import type { TraceEvent } from "./types.js";

describe("RED2 procedure trace serialization", () => {
  it("RED2 P2-EVID-3 the dedicated admission outcome survives GenAI span export", () => {
    const event: TraceEvent = {
      id: "procedure-admission", traceId: "trace-one", runId: "run-one",
      timestamp: "2026-01-01T00:00:00.000Z", kind: "memory.procedures.admitted",
      data: { outcome: "admitted", count: 1, codeUnits: 42,
        selected: [{ recordId: "procedure-one", candidateId: "candidate-one", decisionReceiptId: "receipt-one", decisionHash: "a".repeat(64) }],
        rejected: { approval: 0, tenant: 0, admission: 0, superseded: 0 }, budget: { count: 0, characters: 0 } }
    };
    const spans = toOpenTelemetryGenAISpans([event]);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: event.kind, attributes: { "gen_ai.operation.name": "memory", ...event.data } });
    expect(JSON.parse(JSON.stringify(spans[0]!.attributes))).toMatchObject(event.data);
  });
});
