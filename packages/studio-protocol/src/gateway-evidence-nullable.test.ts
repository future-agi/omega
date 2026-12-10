import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import * as publicApi from "./index.js";
import { STUDIO_MODEL_CALL_COMPONENT_SCHEMAS, parseStudioGatewayRequest, parseStudioGatewayRequests, parseStudioModelGatewayEvent } from "./calls.js";

// GWEV-R4-SOL-01. A step-only row (a workflow step failed before or outside any model invocation) has no runtime run id,
// model or turn: null means missing. Only null is accepted in place of a value; everything else rejects as before.
const ulid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const evidence = { dispatched: false, gatewayRequestId: ulid, clientRequestId: "client-step-demo" };
const request = { requestKey: "request", callId: "call", executionId: "execution", runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final", evidence };
const stepRow = { requestKey: "step-row", callId: "step_call", executionId: "execution", runtimeRunId: null, model: null, turn: null, phase: "final", evidence };
const envelope = { timestamp: "2026-11-06T00:00:00Z", workflowId: "workflow", workflowRunId: "execution", traceId: "trace", nodeId: "draft" };
const call = { callId: "legacy", model: "demo", turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null, toolCalls: [], content: null };
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const validate = (name: string, value: unknown) => publicApi.validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);
const nullable = ["runtimeRunId", "model", "turn"] as const;
const invalid: Array<[string, unknown]> = [
  ["runtimeRunId", ""], ["runtimeRunId", "   "], ["runtimeRunId", "bad\nid"], ["runtimeRunId", 7], ["runtimeRunId", {}], ["runtimeRunId", []],
  ["model", 7], ["model", false], ["model", {}], ["model", []],
  ["turn", -1], ["turn", 1.5], ["turn", Number.NaN], ["turn", Number.POSITIVE_INFINITY], ["turn", 2 ** 53], ["turn", "0"], ["turn", true], ["turn", []]
];
const without = (row: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));

describe("nullable runtimeRunId, model and turn on a gateway request", () => {
  it.each(nullable)("accepts null for %s alone and keeps every other field", (key) => {
    expect(parseStudioGatewayRequest({ ...request, [key]: null })).toStrictEqual({ ...request, [key]: null });
  });
  it("accepts all three null, round trips the early event, and validates against the published schemas", () => {
    const event = { ...envelope, kind: "studio.model.gateway", metadata: { gatewayRequest: stepRow } };
    expect(parseStudioGatewayRequest(stepRow)).toStrictEqual(stepRow);
    expect(parseStudioModelGatewayEvent(JSON.parse(JSON.stringify(event)))).toStrictEqual(event);
    expect(validate("StudioGatewayRequest", stepRow)).toEqual([]);
    expect(validate("StudioModelGatewayEvent", event)).toEqual([]);
    expect(validate("StudioModelCall", { ...call, gatewayRequests: [stepRow, request] })).toEqual([]);
  });
  it("a pending row with nulls still ignores unproven evidence", () => {
    expect(parseStudioGatewayRequest({ ...stepRow, phase: "pending" })?.evidence)
      .toStrictEqual({ dispatched: "unknown", gatewayRequestId: null, clientRequestId: null });
  });
  it("lists null rows next to old rows and still drops invalid ones", () => {
    const rows = parseStudioGatewayRequests([stepRow, { ...stepRow, requestKey: "bad", turn: -1 }, request]);
    expect(rows.map((row) => row.requestKey)).toEqual(["step-row", "request"]);
  });

  it.each(nullable)("still rejects %s when it is undefined or the key is missing", (key) => {
    expect(parseStudioGatewayRequest({ ...request, [key]: undefined })).toBeUndefined();
    expect(parseStudioGatewayRequest(without(request, key))).toBeUndefined();
    expect(parseStudioGatewayRequest({ ...stepRow, [key]: undefined })).toBeUndefined();
    expect(parseStudioGatewayRequest(without(stepRow, key))).toBeUndefined();
    expect(validate("StudioGatewayRequest", without(stepRow, key)).length).toBeGreaterThan(0);
  });
  it.each(invalid)("still rejects an invalid %s (%j)", (key, value) => {
    expect(parseStudioGatewayRequest({ ...request, [key]: value })).toBeUndefined();
    expect(parseStudioGatewayRequest({ ...stepRow, [key]: value })).toBeUndefined();
  });
  it.each<[string, unknown]>([["runtimeRunId", ""], ["model", 7], ["turn", -1], ["turn", 1.5]])("the schema refuses %s %j", (key, value) => {
    expect(validate("StudioGatewayRequest", { ...stepRow, [key]: value }).length).toBeGreaterThan(0);
  });
  it("keeps the identity fields that were never nullable required", () => {
    for (const key of ["requestKey", "callId", "executionId", "phase"]) {
      expect(parseStudioGatewayRequest({ ...stepRow, [key]: null })).toBeUndefined();
    }
    expect(STUDIO_MODEL_CALL_COMPONENT_SCHEMAS.StudioGatewayRequest!.required).toEqual([
      "requestKey", "callId", "executionId", "runtimeRunId", "model", "turn", "phase", "evidence"
    ]);
  });

  it("an old event without nulls parses exactly as before", () => {
    const old = { ...envelope, workflowRunId: "execution", kind: "studio.model.gateway", nodeKind: "agent", metadata: { gatewayRequest: request } };
    const parsed = parseStudioModelGatewayEvent(JSON.parse(JSON.stringify(old)));
    // A hand-written expectation, not a copy of the input: no field appears, disappears or changes type.
    expect(parsed).toStrictEqual({
      kind: "studio.model.gateway", timestamp: "2026-11-06T00:00:00Z", workflowId: "workflow", workflowRunId: "execution", traceId: "trace", nodeId: "draft",
      nodeKind: "agent",
      metadata: { gatewayRequest: {
        requestKey: "request", callId: "call", executionId: "execution", runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final",
        evidence: { dispatched: false, gatewayRequestId: ulid, clientRequestId: "client-step-demo" }
      } }
    });
    expect(Object.keys(parsed!.metadata.gatewayRequest).sort()).toEqual([
      "callId", "evidence", "executionId", "model", "phase", "requestKey", "runtimeRunId", "turn"
    ]);
  });
});
