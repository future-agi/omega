import { describe, expect, it } from "vitest";
import { foldGatewayEvidence, type GatewayEvidenceRow } from "./gateway-evidence.js";
const evidence = { dispatched: true, gatewayRequestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "client-demo-a" };
const request = { requestKey: "http-a", callId: "call-a", executionId: "continue-execution", runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final", evidence };
const envelope = { timestamp: "2026-11-06T00:00:00Z", workflowId: "workflow", workflowRunId: "continue-execution", traceId: "trace", nodeId: "draft" };
const event = (row: object = request) => ({ ...envelope, kind: "studio.model.gateway", metadata: { gatewayRequest: row } });

describe("per-endpoint immutable gateway projection", () => {
  it("accepts a Continue execution different from its durable run, idempotently", () => {
    const rows = foldGatewayEvidence([], "durable-run", event(), 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: "durable-run", nodeId: "draft", sequence: 1, request });
    expect(foldGatewayEvidence(rows, "durable-run", event(), 2)).toBe(rows);
  });
  it("upgrades pending once and locks first final, including unknown", () => {
    const pending = { ...request, phase: "pending", evidence: { dispatched: "unknown" } };
    let rows = foldGatewayEvidence([], "run", event(pending), 1);
    rows = foldGatewayEvidence(rows, "run", event({ ...request, evidence: { dispatched: "garbage" } }), 2);
    const locked = rows;
    expect(rows[0]!.request.evidence.dispatched).toBe("unknown");
    expect(rows[0]!.sequence).toBe(1);
    rows = foldGatewayEvidence(rows, "run", event(), 3);
    expect(rows).toBe(locked);
    expect(foldGatewayEvidence(rows, "run", event(pending), 4)).toBe(locked);
  });
  it("keeps two requests and old early rows through completion, terminal events and malformed optional fields", () => {
    let rows = foldGatewayEvidence([], "run", event(), 1);
    rows = foldGatewayEvidence(rows, "run", event({ ...request, requestKey: "http-b", callId: "call-b" }), 2);
    for (const kind of ["studio.end", "studio.error", "studio.model.called", "workflow.failed"]) {
      expect(foldGatewayEvidence(rows, "run", { ...envelope, kind, metadata: { modelCall: { gatewayRequests: "bad" } } }, 3)).toBe(rows);
    }
    expect(rows.map((r) => r.request.requestKey)).toEqual(["http-a", "http-b"]);
    expect(foldGatewayEvidence(rows, "new-run", event(), 1)).toHaveLength(1);
    expect(foldGatewayEvidence(rows, "new-run", { kind: "legacy" }, 1)).toEqual([]);
  });
  it("accepts optional completion evidence only for its exact invocation and execution", () => {
    const called = (row: object) => ({ ...envelope, kind: "studio.model.called", metadata: { modelCall: { callId: "call-a", gatewayRequests: [row] } } });
    expect(foldGatewayEvidence([], "run", called(request), 1)).toHaveLength(1);
    expect(foldGatewayEvidence([], "run", called({ ...request, callId: "other-call" }), 1)).toEqual([]);
    expect(foldGatewayEvidence([], "run", event({ ...request, executionId: "other-execution" }), 1)).toEqual([]);
    const old: readonly GatewayEvidenceRow[] = [];
    expect(foldGatewayEvidence(old, "run", { kind: "studio.model.called", metadata: { modelCall: {} } }, 1)).toBe(old);
  });
});
