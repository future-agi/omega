// The README describes the conformance run the kit performs. It said the default run sends every action
// goal and triggers the emergency stop after the default became read-only (f8da8f20a).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runOmegaRos2RoboticsProviderConformanceKit } from "./index.js";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

async function defaultKitCalls(): Promise<readonly string[]> {
  const calls: string[] = [];
  const called = <T>(name: string, output: T) => () => {
    calls.push(name);
    return output;
  };
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "readme-robot",
    robotId: "readme-robot-1",
    namespace: "/readme",
    bindingOptions: {
      sensorSubscriptions: [{ id: "odom", topic: "/readme/odom", read: called("read", { payload: { x: 0 } }) }],
      serviceClients: [{ id: "battery", service: "/readme/battery_state", call: called("call", { ok: true }) }],
      actionClients: [{ id: "nav", action: "/readme/navigate_to_pose", goal: { x: 2 }, sendGoal: called("goal", { accepted: true }) }],
      emergencyStop: { id: "estop", service: "/readme/emergency_stop", stop: called("estop", { stopped: true }) }
    }
  });
  const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
  expect(gates.action_smoke).toBe("skipped");
  expect(gates.emergency_stop_smoke).toBe("skipped");
  expect(kit.status).toBe("unverified");
  expect(kit.ready).toBe(false);
  return calls;
}

describe("@omega/robotics-ros2-provider README", () => {
  it("says the default conformance run is read-only, which is what the kit runs", async () => {
    expect(await defaultKitCalls()).toEqual(["read", "call"]);

    expect(readme).toContain("## Safety: the default conformance run is read-only");
    expect(readme).toContain("| `actionClients` | not called | **sends each goal** with `sendGoal(goal)` |");
    expect(readme).not.toContain("the default conformance run moves the robot");
    expect(readme).not.toContain("SIMULATOR is the kit's default");
  });
});
