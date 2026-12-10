// The README states what the read-only smoke forms report (F-L12-01 verify H1). A skipped smoke kind
// keeps a report from `passed`, and a declared flag or protocol with no evidence makes it `unverified`:
// the default descriptor declares `traceExport` and the `custom` protocol, which nothing exercises
// without a probe. One case per README statement.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as robotics from "./index.js";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
const robot = { id: "readme-status-robot", provider: "ros2", robotId: "readme-status-robot-1" } as const;
const READ_ONLY = { actionProbeIds: [], emergencyStopProbeIds: [] } as const;

async function run(smoke: false | robotics.OmegaRoboticsAdapterSmokeOptions, probes: Partial<robotics.OmegaRoboticsAdapterConformanceOptions> = {}) {
  const binding = robotics.createOmegaRoboticsAdapterBinding(robot, {
    sensorProbes: [{ id: "odom", topic: "/odom", read: () => ({ payload: { x: 0 } }) }],
    serviceProbes: [{ id: "battery", service: "/battery_state", call: () => ({ ok: true }) }]
  });
  const report = await robotics.runOmegaRoboticsAdapterConformance({
    descriptor: robotics.createOmegaRoboticsAdapterDescriptor(robot),
    binding,
    smoke,
    ...probes
  });
  return { status: report.status, unverified: report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id) };
}

describe("@omega/robotics-adapter README: the status of the read-only smoke forms", () => {
  it("the read-only form and smoke: false are unverified with the default descriptor, as the README says", async () => {
    const unverified = { status: "unverified", unverified: ["capability_probe:traceExport", "protocol_probe:custom"] };
    expect(await run(READ_ONLY)).toEqual(unverified);
    expect(await run(false)).toEqual(unverified);
    expect(readme).not.toContain("Both report `warning`.");
    expect(readme).toContain(
      "Both are at best `warning`. With the default descriptor, which declares `traceExport` and the `custom` protocol, and no probe for them, both are `unverified`."
    );
  });

  it("a skipped smoke kind gives warning only when every declared flag and protocol has evidence, as the README says", async () => {
    const probes = { capabilityProbes: { traceExport: () => ({ ok: true }) }, protocolProbes: { custom: () => ({ ok: true }) } };
    expect(await run(READ_ONLY, probes)).toEqual({ status: "warning", unverified: [] });
    expect(await run(READ_ONLY)).toMatchObject({ status: "unverified" });
    expect(readme).toContain(
      "which makes the whole report at best `warning`, and `unverified` when a declared flag or protocol has no evidence (next item)."
    );
  });
});
