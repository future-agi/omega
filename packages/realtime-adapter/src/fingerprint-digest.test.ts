// Known issue #80, "Evidence files are trusted as given": the realtime conformance release evidence's default
// fingerprint is a sha256 of the report's canonical JSON, not the label `<report id>:<checkedAt>:<status>`, so
// two reports with the same id, time and status but different gates no longer share a fingerprint.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@omega/core";
import { omegaRealtimeAdapterConformanceReportToReleaseEvidence, type OmegaRealtimeAdapterConformanceReport } from "./index.js";

function report(gateStatus: "passed" | "failed"): OmegaRealtimeAdapterConformanceReport {
  return {
    id: "realtime_adapter_conformance_desk-room",
    adapterId: "desk-room",
    status: "passed",
    checkedAt: "2026-09-25T09:00:00.000Z",
    descriptor: { id: "desk-room", provider: "fake", protocols: ["websocket"], runtimes: ["server"], capabilities: {} },
    gates: [{ id: "descriptor", label: "Descriptor", status: gateStatus, summary: "Descriptor checked." }],
    summary: "Realtime adapter desk-room passed."
  } as unknown as OmegaRealtimeAdapterConformanceReport;
}

function sha256OfReport(value: unknown): string {
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex");
}

describe("realtime conformance fingerprint (known issue #80)", () => {
  it("defaults to a sha256 of the report content", () => {
    const value = report("passed");
    expect(omegaRealtimeAdapterConformanceReportToReleaseEvidence(value).fingerprint).toBe(sha256OfReport(value));
  });

  it("changes when the report's gates change, even with the same id, time and status", () => {
    expect(omegaRealtimeAdapterConformanceReportToReleaseEvidence(report("passed")).fingerprint)
      .not.toBe(omegaRealtimeAdapterConformanceReportToReleaseEvidence(report("failed")).fingerprint);
  });

  it("keeps a fingerprint the caller passes", () => {
    expect(omegaRealtimeAdapterConformanceReportToReleaseEvidence(report("passed"), { fingerprint: "sha256:9f2c41" }).fingerprint)
      .toBe("sha256:9f2c41");
  });

  it("matches a golden digest, so a change to key order or number formatting is caught", () => {
    // sha256 of the report's canonical JSON (keys sorted, no whitespace), computed outside Omega.
    expect(omegaRealtimeAdapterConformanceReportToReleaseEvidence(report("passed")).fingerprint)
      .toBe("759b64d471b2e3a193980e3b511909e457c655f002d2e280459a8d611899712b");
  });
});
