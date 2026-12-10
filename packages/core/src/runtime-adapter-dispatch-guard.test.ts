import { describe, expect, it } from "vitest";
import {
  assertRuntimeAdapterDispatchAllowed,
  evaluateRuntimeAdapterDispatchAdmission,
  isRuntimeAdapterDispatchRefusedError,
  RuntimeAdapterDispatchRefusedError
} from "./runtime-adapter-dispatch-guard.js";

describe("runtime adapter dispatch guard (OMEGA-QA-026)", () => {
  it("refuses dispatch for a retired adapter", () => {
    const admission = evaluateRuntimeAdapterDispatchAdmission({
      adapterId: "runtime_peer",
      lifecycle: { id: "lc_1", status: "retired" }
    });
    expect(admission.allowed).toBe(false);
    expect(admission.code).toBe("adapter_retired");
    expect(admission.reason).toContain("no invocation was recorded");
  });

  it("refuses dispatch for a rejected adapter", () => {
    expect(evaluateRuntimeAdapterDispatchAdmission({
      adapterId: "runtime_peer",
      lifecycle: { status: "rejected" }
    })).toMatchObject({ allowed: false, code: "adapter_rejected" });
  });

  it("allows a promoted adapter", () => {
    expect(evaluateRuntimeAdapterDispatchAdmission({
      adapterId: "runtime_peer",
      lifecycle: { status: "promoted" }
    }).allowed).toBe(true);
  });

  it("allows an adapter that was never governed, leaving readiness as the only gate", () => {
    expect(evaluateRuntimeAdapterDispatchAdmission({ adapterId: "runtime_peer" }).allowed).toBe(true);
  });

  it("carries the retirement reason into the refusal", () => {
    const admission = evaluateRuntimeAdapterDispatchAdmission({
      adapterId: "runtime_peer",
      lifecycle: { status: "retired", reason: "vendor contract ended" }
    });
    expect(admission.reason).toContain("vendor contract ended");
  });

  it("throws a typed error that renders a machine-readable receipt", () => {
    let caught: unknown;
    try {
      assertRuntimeAdapterDispatchAllowed({ adapterId: "runtime_peer", lifecycle: { id: "lc_9", status: "retired" } });
    } catch (error) {
      caught = error;
    }
    expect(isRuntimeAdapterDispatchRefusedError(caught)).toBe(true);
    expect((caught as RuntimeAdapterDispatchRefusedError).toReceipt()).toMatchObject({
      refused: true,
      code: "adapter_retired",
      adapterId: "runtime_peer",
      lifecycleStatus: "retired",
      lifecycleRecordId: "lc_9"
    });
  });

  it("does not throw for an allowed adapter", () => {
    expect(() => assertRuntimeAdapterDispatchAllowed({
      adapterId: "runtime_peer",
      lifecycle: { status: "accepted" }
    })).not.toThrow();
  });
});
