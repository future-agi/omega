// Known issue #80, "Evidence files are trusted as given": the robotics conformance release evidence's default
// fingerprint is a sha256 of the report's canonical JSON, not the label `<report id>:<checkedAt>:<status>`.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@omega/core";
import { omegaRoboticsAdapterConformanceReportToReleaseEvidence, type OmegaRoboticsAdapterConformanceReport } from "./index.js";

function report(gateStatus: "passed" | "failed"): OmegaRoboticsAdapterConformanceReport {
  return {
    id: "robotics_adapter_conformance_turtlebot4",
    adapterId: "turtlebot4",
    status: "passed",
    checkedAt: "2026-09-25T09:00:00.000Z",
    descriptor: { provider: "fake", robotId: "turtlebot4", protocols: ["ros2"] },
    transportBinding: { id: "ros2", family: "robotics", transportProtocol: "ros2" },
    smokeResults: [],
    gates: [{ id: "descriptor", label: "Descriptor", status: gateStatus, summary: "Descriptor checked." }],
    summary: "Robotics adapter turtlebot4 passed."
  } as unknown as OmegaRoboticsAdapterConformanceReport;
}

function sha256OfReport(value: unknown): string {
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex");
}

describe("robotics conformance fingerprint (known issue #80)", () => {
  it("defaults to a sha256 of the report content", () => {
    const value = report("passed");
    expect(omegaRoboticsAdapterConformanceReportToReleaseEvidence(value).fingerprint).toBe(sha256OfReport(value));
  });

  it("changes when the report's gates change, even with the same id, time and status", () => {
    expect(omegaRoboticsAdapterConformanceReportToReleaseEvidence(report("passed")).fingerprint)
      .not.toBe(omegaRoboticsAdapterConformanceReportToReleaseEvidence(report("failed")).fingerprint);
  });
});
