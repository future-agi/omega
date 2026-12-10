import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import * as publicApi from "./index.js";
import * as browser from "./client/index.js";
import { STUDIO_MODEL_CALL_COMPONENT_SCHEMAS, normalizeStudioGatewayEvidence, parseStudioGatewayRequest, parseStudioModelGatewayEvent } from "./calls.js";

const evidence = { dispatched: true, gatewayRequestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "client-demo-a" };
const request = { requestKey: "request", callId: "call", executionId: "execution", runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final", evidence };
const envelope = { timestamp: "2026-11-06T00:00:00Z", workflowId: "workflow", workflowRunId: "execution", traceId: "trace", nodeId: "node" };
const call = { callId: "legacy", model: "demo", turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null, toolCalls: [], content: null };
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const validate = (name: string, value: unknown) => publicApi.validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);

describe("additive gateway evidence protocol", () => {
  it("leaves legacy model-call requirements and completion envelopes unchanged", () => {
    expect(STUDIO_MODEL_CALL_COMPONENT_SCHEMAS.StudioModelCall!.required).toEqual([
      "callId", "model", "turn", "startedAt", "durationMs", "usage", "costUsd", "toolCalls", "content"
    ]);
    expect(validate("StudioModelCall", call)).toEqual([]);
    expect(validate("StudioModelCallEvent", { ...envelope, kind: "studio.model.called", metadata: { modelCall: call } })).toEqual([]);
    expect(parseStudioModelGatewayEvent({ ...envelope, kind: "studio.model.called", metadata: { modelCall: call } })).toBeUndefined();
  });
  it.each([true, false, "unknown"])("round trips optional arrays and early event with dispatch %s", (dispatched) => {
    const row = { ...request, evidence: { ...evidence, dispatched, clientRequestId: null } };
    expect(validate("StudioModelCall", { ...call, gatewayRequests: [row] })).toEqual([]);
    const event = { ...envelope, kind: "studio.model.gateway", metadata: { gatewayRequest: row } };
    expect(validate("StudioModelGatewayEvent", event)).toEqual([]);
    expect(parseStudioModelGatewayEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });
  it("normalizes malformed evidence without rejecting a request or inventing false", () => {
    expect(parseStudioGatewayRequest({ ...request, evidence: { dispatched: "false", gatewayRequestId: "bad", clientRequestId: "client-demo-a" } })?.evidence)
      .toEqual({ dispatched: "unknown", gatewayRequestId: null, clientRequestId: "client-demo-a" });
    expect(normalizeStudioGatewayEvidence(Object.create(evidence))).toEqual({ dispatched: "unknown", gatewayRequestId: null, clientRequestId: null });
    expect(parseStudioGatewayRequest(Object.create(request))).toBeUndefined();
    expect(() => normalizeStudioGatewayEvidence(Object.defineProperty({}, "dispatched", { get() { throw Error("getter"); } }))).not.toThrow();
    expect(parseStudioGatewayRequest({ ...request, turn: NaN })).toBeUndefined();
  });
  it("exposes the browser-safe helpers through both existing barrels", () => {
    expect(publicApi.parseStudioModelGatewayEvent).toBe(parseStudioModelGatewayEvent);
    expect(browser.parseStudioModelGatewayEvent).toBe(parseStudioModelGatewayEvent);
    expect(browser.normalizeStudioGatewayEvidence).toBe(normalizeStudioGatewayEvidence);
  });
});
