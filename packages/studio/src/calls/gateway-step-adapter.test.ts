import { describe, expect, it, vi } from "vitest";
import { readStudioGatewayEvidence } from "./gateway-evidence.js";

const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const snapshot = { dispatched: false, requestId: id, clientRequestId: "client-step-demo" };
const unknown = { dispatched: "unknown", gatewayRequestId: null, clientRequestId: null };

describe("the single adapter opens only the planned step evidence carriers", () => {
  it.each(["workflow.step.retrying", "workflow.step.failed"])("reads %s metadata, not raw top-level lookalikes", (kind) => {
    const value = { kind, gatewayEvidence: { dispatched: true }, metadata: { gatewayEvidence: snapshot } };
    expect(readStudioGatewayEvidence(value)).toMatchObject({ phase: "final", evidence: {
      dispatched: false, gatewayRequestId: id, clientRequestId: "client-step-demo"
    } });
    expect(readStudioGatewayEvidence({ kind, gatewayEvidence: snapshot }).phase).toBe("absent");
  });
  it("reads the failed step result, but only on a failed event and only if event metadata has no snapshot", () => {
    const step = { status: "failed", metadata: { gatewayEvidence: snapshot } };
    expect(readStudioGatewayEvidence({ kind: "workflow.step.failed", step }).evidence.gatewayRequestId).toBe(id);
    expect(readStudioGatewayEvidence({ kind: "workflow.step.failed", metadata: { gatewayEvidence: null }, step }).evidence).toEqual(unknown);
    expect(readStudioGatewayEvidence({ kind: "workflow.step.retrying", step }).phase).toBe("absent");
    expect(readStudioGatewayEvidence({ kind: "workflow.step.failed", step: { ...step, status: "succeeded" } }).phase).toBe("absent");
  });
  it("does not invoke getters or adopt inherited metadata/snapshots", () => {
    const get = vi.fn(() => ({ gatewayEvidence: snapshot }));
    const event = { kind: "workflow.step.failed" };
    expect(readStudioGatewayEvidence(Object.defineProperty({ ...event }, "metadata", { get })).phase).toBe("absent");
    expect(readStudioGatewayEvidence(Object.assign(Object.create({ metadata: { gatewayEvidence: snapshot } }), event)).phase).toBe("absent");
    expect(readStudioGatewayEvidence({ ...event, metadata: Object.create({ gatewayEvidence: snapshot }) }).phase).toBe("absent");
    expect(readStudioGatewayEvidence({ ...event, metadata: Object.defineProperty({}, "gatewayEvidence", { get }) })).toMatchObject({ phase: "final", evidence: unknown });
    expect(readStudioGatewayEvidence({ ...event, step: Object.defineProperty({ status: "failed" }, "metadata", { get }) }).phase).toBe("absent");
    expect(get).not.toHaveBeenCalled();
  });
  it("does not traverse causes on a step's metadata or a nonfailure workflow event", () => {
    expect(readStudioGatewayEvidence({ kind: "workflow.step.failed", metadata: { cause: { gatewayEvidence: snapshot } } }).phase).toBe("absent");
    expect(readStudioGatewayEvidence({ kind: "workflow.step.finished", metadata: { gatewayEvidence: snapshot } }).phase).toBe("absent");
  });
});
