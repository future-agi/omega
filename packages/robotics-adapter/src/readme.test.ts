// The README and the package index describe the smoke step the code runs. Both said the default smoke
// sends action goals and triggers the emergency stop after the default became read-only (f8da8f20a).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createOmegaRoboticsAdapterBinding,
  createOmegaRoboticsAdapterDescriptor,
  runOmegaRoboticsAdapterConformance
} from "./index.js";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const readme = read("../README.md");
const packageRow = read("../../../docs/public-docs/reference/index.md")
  .split("\n")
  .find((line) => line.startsWith("| [`@omega/robotics-adapter`]"));

const robot = { id: "readme-robot", provider: "ros2", robotId: "readme-robot-1" } as const;

async function defaultSmokeCalls(): Promise<readonly string[]> {
  const calls: string[] = [];
  const called = <T>(name: string, output: T) => () => {
    calls.push(name);
    return output;
  };
  const binding = createOmegaRoboticsAdapterBinding(robot, {
    sensorProbes: [{ id: "odom", topic: "/odom", read: called("read", { payload: { x: 0 } }) }],
    serviceProbes: [{ id: "battery", service: "/battery_state", call: called("call", { ok: true }) }],
    actionProbes: [{ id: "nav", action: "/navigate_to_pose", goal: { x: 2 }, sendGoal: called("goal", { accepted: true }) }],
    emergencyStopProbes: [{ id: "estop", stop: called("estop", { stopped: true }) }]
  });
  const report = await runOmegaRoboticsAdapterConformance({
    descriptor: createOmegaRoboticsAdapterDescriptor(robot),
    binding,
    requiredActionProbes: 1,
    requiredEmergencyStopProbes: 1
  });
  const gates = Object.fromEntries(report.gates.map((gate) => [gate.id, gate.status]));
  expect(gates.action_smoke).toBe("skipped");
  expect(gates.emergency_stop_smoke).toBe("skipped");
  expect(report.status).toBe("unverified");
  return calls;
}

describe("@omega/robotics-adapter README", () => {
  it("says the default smoke is read-only, which is what the code runs", async () => {
    expect(await defaultSmokeCalls()).toEqual(["read", "call"]);

    expect(readme).toContain("## Safety: the default smoke is read-only");
    expect(readme).toContain("| `{ motion: true }` | also **every action probe's `sendGoal(goal)`**");
    expect(readme).not.toContain("the default smoke executes every probe");
    expect(readme).not.toContain("the default run commands the robot");

    expect(packageRow).toContain("The default smoke is read-only");
    expect(packageRow).not.toContain("The default smoke runs every probe");
  });
});
