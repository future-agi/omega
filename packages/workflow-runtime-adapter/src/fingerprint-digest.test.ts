// Known issue #80, "Evidence files are trusted as given": the workflow runtime conformance release evidence's
// default fingerprint is a sha256 of the report's canonical JSON, not `<report id>:<checkedAt>:<status>`.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@omega/core";
import {
  omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence,
  type OmegaWorkflowRuntimeAdapterConformanceReport
} from "./index.js";

function report(gateStatus: "passed" | "failed"): OmegaWorkflowRuntimeAdapterConformanceReport {
  return {
    id: "workflow_runtime_adapter_conformance_local",
    adapterId: "local",
    status: "passed",
    checkedAt: "2026-09-25T09:00:00.000Z",
    manifest: { manifest: { adapterFamily: "local", runtimeProtocols: ["http"], modalities: ["text"], capabilities: ["invoke"] } },
    readiness: { status: "ready" },
    lifecycle: { status: "active" },
    registryPayload: { manifests: [], readiness: [], lifecycle: [] },
    registryPayloadValidated: true,
    gates: [{ id: "manifest", label: "Manifest", status: gateStatus, summary: "Manifest checked." }],
    summary: "Workflow runtime adapter local passed."
  } as unknown as OmegaWorkflowRuntimeAdapterConformanceReport;
}

function sha256OfReport(value: unknown): string {
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex");
}

describe("workflow runtime conformance fingerprint (known issue #80)", () => {
  it("defaults to a sha256 of the report content", () => {
    const value = report("passed");
    expect(omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence(value).fingerprint).toBe(sha256OfReport(value));
  });

  it("changes when the report's gates change, even with the same id, time and status", () => {
    expect(omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence(report("passed")).fingerprint)
      .not.toBe(omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence(report("failed")).fingerprint);
  });
});
