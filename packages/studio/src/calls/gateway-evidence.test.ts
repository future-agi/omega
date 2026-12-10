import { describe, expect, it, vi } from "vitest";
import { readStudioGatewayEvidence } from "./gateway-evidence.js";

const unknown = { dispatched: "unknown", gatewayRequestId: null, clientRequestId: null };
const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const snapshot = (extra: object = {}) => ({ dispatched: true, requestId: id, clientRequestId: "client-demo-a", ...extra });
const carrier = (gatewayEvidence: unknown) => ({ gatewayEvidence });

describe("the sole r6d structural evidence adapter", () => {
  it.each([true, false, "unknown"] as const)("accepts the own-data r6d snapshot (%s)", (dispatched) => {
    const got = readStudioGatewayEvidence({ kind: "model.stream.started", gatewayEvidence: snapshot({ dispatched }) });
    expect(got.phase).toBe("final");
    expect(got.evidence).toEqual({ dispatched, gatewayRequestId: id, clientRequestId: "client-demo-a" });
    expect(readStudioGatewayEvidence({ content: "answer", gatewayEvidence: snapshot({ dispatched }) }).evidence).toEqual(got.evidence);
  });
  it.each([undefined, "yes", 1, 0, "TRUE", "true", "false", null, {}, []])("malformed dispatched %s is unknown, never false", (dispatched) => {
    expect(readStudioGatewayEvidence(carrier({ dispatched })).evidence).toEqual(unknown);
  });
  it.each([undefined, null, 1, "false", []])("malformed snapshot %s is all unknown", (value) => {
    expect(readStudioGatewayEvidence(carrier(value))).toMatchObject({ phase: "final", evidence: unknown });
  });
  it("absence and inherited fields never become evidence", () => {
    for (const subject of [undefined, null, {}, Object.create(carrier(snapshot()))]) {
      expect(readStudioGatewayEvidence(subject)).toMatchObject({ phase: "absent", evidence: unknown });
    }
    expect(readStudioGatewayEvidence(carrier(Object.create(snapshot()))).evidence).toEqual(unknown);
  });
  it("does not invoke accessors, including nonthrowing ones", () => {
    const get = vi.fn(() => snapshot());
    expect(readStudioGatewayEvidence(Object.defineProperty({}, "gatewayEvidence", { get })).evidence).toEqual(unknown);
    const fields = Object.fromEntries(["dispatched", "requestId", "clientRequestId"].map((name) => [name, { get }]));
    expect(readStudioGatewayEvidence(carrier(Object.defineProperties({}, fields))).evidence).toEqual(unknown);
    const bad = new Proxy({}, { getOwnPropertyDescriptor() { throw Error("unreadable"); } });
    expect(readStudioGatewayEvidence(bad).evidence).toEqual(unknown);
    expect(get).not.toHaveBeenCalled();
  });
  it("reads failed-event errors and at most three error objects in an own-data cause chain", () => {
    const refusal = Object.assign(new Error("refused"), { name: "OneKeyGatewayRefusalError", gatewayEvidence: snapshot({ dispatched: false }) });
    expect(readStudioGatewayEvidence(refusal).evidence.dispatched).toBe(false);
    expect(readStudioGatewayEvidence({ kind: "model.stream.failed", error: { cause: { cause: refusal } } }).evidence.dispatched).toBe(false);
    expect(readStudioGatewayEvidence({ cause: { cause: { cause: refusal } } })).toMatchObject({ phase: "absent", evidence: unknown });
    const cycle: { cause?: object } = {}; cycle.cause = cycle;
    expect(readStudioGatewayEvidence(cycle).phase).toBe("absent");
    expect(readStudioGatewayEvidence({ kind: "model.stream.delta", error: refusal }).phase).toBe("absent");
    expect(readStudioGatewayEvidence(Object.create({ cause: refusal })).phase).toBe("absent");
  });
  it("locks the closest explicit snapshot even if malformed, instead of adopting a deeper value", () => {
    expect(readStudioGatewayEvidence({ gatewayEvidence: null, cause: carrier(snapshot({ dispatched: false })) }).evidence).toEqual(unknown);
  });
  it("validates the gateway ULID and a separate printable, nonspace echo of at most 128 characters", () => {
    for (const requestId of ["provider-id", id.toLowerCase(), ` ${id}`, "81ARZ3NDEKTSV4RRFFQ69G5FAV"]) {
      expect(readStudioGatewayEvidence(carrier(snapshot({ requestId }))).evidence.gatewayRequestId).toBeNull();
    }
    for (const clientRequestId of ["", "space here", "tab\there", "line\nbreak", "é", "x".repeat(129), "\x7f"]) {
      expect(readStudioGatewayEvidence(carrier(snapshot({ clientRequestId }))).evidence.clientRequestId).toBeNull();
    }
    expect(readStudioGatewayEvidence(carrier({ dispatched: true, clientRequestId: id })).evidence)
      .toEqual({ dispatched: true, gatewayRequestId: null, clientRequestId: id });
    expect(readStudioGatewayEvidence(carrier({ dispatched: false, requestId: id })).evidence)
      .toEqual({ dispatched: false, gatewayRequestId: id, clientRequestId: null });
    expect(readStudioGatewayEvidence(carrier(snapshot({ clientRequestId: "x".repeat(128) }))).evidence.clientRequestId).toHaveLength(128);
  });
  it("never reads headers, bodies, metadata, provider ids or status", () => {
    const get = vi.fn(() => { throw Error("must not read"); });
    const fields = Object.fromEntries(["headers", "body", "metadata", "providerId", "status"].map((name) => [name, { get }]));
    expect(readStudioGatewayEvidence(Object.defineProperties(carrier(snapshot()), fields)).evidence.gatewayRequestId).toBe(id);
    expect(readStudioGatewayEvidence(Object.defineProperties({}, fields)).evidence).toEqual(unknown);
    expect(get).not.toHaveBeenCalled();
  });
  it("copies and freezes the value-free normalized snapshot", () => {
    const source = snapshot({ dispatched: false });
    const result = readStudioGatewayEvidence(carrier(source));
    source.dispatched = true;
    expect(result.evidence.dispatched).toBe(false);
    expect(Object.isFrozen(result.evidence)).toBe(true);
  });
});
