import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { JsonObject } from "@omega/core";
import type { OmegaRoboticsCapabilityProbes } from "@omega/robotics-adapter";
import { runOmegaRos2RoboticsProviderConformanceKit, type OmegaRos2RoboticsBindingOptions } from "./index.js";

/**
 * The ROS 2 provider against a REAL ROS 2 graph. The container in `test/rosbridge/` runs ROS 2
 * Jazzy, rosbridge (a WebSocket bridge into the graph) and one rclpy robot node that publishes
 * `/odom`, serves `/battery_state` and `/emergency_stop` (std_srvs/Trigger) and runs a
 * `/navigate_to_pose` action (example_interfaces/Fibonacci as a stand-in goal type). This test
 * wraps four rosbridge calls as the provider's clients and runs the conformance kit: the
 * read-only check first, then the full check, then asks the robot what it received.
 *
 *   docker build -t omega-ros2-rosbridge:jazzy packages/robotics-ros2-provider/test/rosbridge
 *   docker run -d --name omega-ros2-robot -m 1g -e ROS_DOMAIN_ID=7 -p 127.0.0.1:59090:9090 omega-ros2-rosbridge:jazzy
 *   pnpm --filter @omega/robotics-ros2-provider exec vitest run src/ros2-rosbridge.docker.test.ts
 *
 * Skipped (an honest report, not a pass) when no rosbridge answers on the port.
 * OMEGA_TEST_ROS2_ROSBRIDGE_URL overrides the address.
 */

const ROSBRIDGE_URL = process.env.OMEGA_TEST_ROS2_ROSBRIDGE_URL ?? "ws://127.0.0.1:59090";

/** A minimal rosbridge v2 client: the four operations the provider's clients need. */
class Rosbridge {
  private next = 0;
  private readonly waiting = new Map<string, (message: JsonObject) => void>();
  private readonly topics = new Map<string, (message: JsonObject) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as JsonObject;
      if (message.op === "publish") this.topics.get(String(message.topic))?.(message.msg as JsonObject);
      const id = typeof message.id === "string" ? message.id : undefined;
      if (id !== undefined && this.waiting.has(id)) {
        if (message.op === "action_feedback") return;
        this.waiting.get(id)!(message);
        this.waiting.delete(id);
      }
    });
  }

  static open(url: string, timeoutMs = 1500): Promise<Rosbridge> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`rosbridge did not answer at ${url}`));
      }, timeoutMs);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new Rosbridge(socket));
      }, { once: true });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`rosbridge did not answer at ${url}`));
      }, { once: true });
    });
  }

  private request(body: JsonObject, timeoutMs = 10_000): Promise<JsonObject> {
    const id = `omega-${++this.next}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`rosbridge ${String(body.op)} timed out`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        if (message.result === false) reject(new Error(`rosbridge ${String(body.op)} failed: ${JSON.stringify(message.values)}`));
        else resolve(message);
      });
      this.socket.send(JSON.stringify({ ...body, id }));
    });
  }

  /** The next message on a topic. */
  nextMessage(topic: string, type: string, timeoutMs = 10_000): Promise<JsonObject> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no message on ${topic}`)), timeoutMs);
      this.topics.set(topic, (message) => {
        clearTimeout(timer);
        this.topics.delete(topic);
        this.socket.send(JSON.stringify({ op: "unsubscribe", topic }));
        resolve(message);
      });
      this.socket.send(JSON.stringify({ op: "subscribe", topic, type }));
    });
  }

  async callService(service: string, type: string, args: JsonObject = {}): Promise<JsonObject> {
    const response = await this.request({ op: "call_service", service, type, args });
    return response.values as JsonObject;
  }

  async sendGoal(action: string, actionType: string, args: JsonObject): Promise<JsonObject> {
    const response = await this.request({ op: "send_action_goal", action, action_type: actionType, args, feedback: false });
    return { status: response.status ?? null, result: response.values ?? null } as JsonObject;
  }

  close(): void {
    this.socket.close();
  }
}

async function reachable(): Promise<Rosbridge | undefined> {
  try {
    return await Rosbridge.open(ROSBRIDGE_URL);
  } catch {
    return undefined;
  }
}
const bridge = await reachable();

/** The provider's four clients, each one rosbridge call against the live robot. `log` records which ones the kit called. */
function liveClients(ros: Rosbridge, log: string[]): OmegaRos2RoboticsBindingOptions {
  return {
    sensorSubscriptions: [{
      id: "odom",
      topic: "/odom",
      modality: "event",
      read: async () => {
        const odom = await ros.nextMessage("/odom", "nav_msgs/msg/Odometry");
        const position = ((odom.pose as JsonObject).pose as JsonObject).position as JsonObject;
        log.push("read /odom");
        return { payload: { x: Number(position.x), frame: String((odom.header as JsonObject).frame_id) } };
      }
    }],
    serviceClients: [{
      id: "battery",
      service: "/battery_state",
      call: async () => {
        log.push("call /battery_state");
        return ros.callService("/battery_state", "std_srvs/srv/Trigger");
      }
    }],
    actionClients: [{
      id: "navigate",
      action: "/navigate_to_pose",
      goal: { order: 3 },
      sendGoal: async (goal) => {
        log.push("goal /navigate_to_pose");
        return ros.sendGoal("/navigate_to_pose", "example_interfaces/action/Fibonacci", goal ?? {});
      }
    }],
    emergencyStop: {
      id: "estop",
      service: "/emergency_stop",
      stop: async () => {
        log.push("stop /emergency_stop");
        return ros.callService("/emergency_stop", "std_srvs/srv/Trigger");
      }
    }
  };
}

/**
 * The test robot declares what this graph can show: a sensor stream, a service, an action goal and an
 * emergency stop, each checked by a probe below, and proof receipts. Every other flag is declared false,
 * because nothing here exercises it: actuatorCommand too, since the graph has no actuator topic of its
 * own (the action is the goal). The kit's requirements drop binary_frame and sandbox with them.
 */
const ROBOT = {
  id: "ros2-jazzy-robot",
  robotId: "omega-test-robot",
  namespace: "/",
  domainId: 7,
  capabilities: {
    actuatorCommand: false, telemetry: false, binaryFrames: false, multimodalInput: false, multimodalOutput: false, duplex: false,
    interrupt: false, orderedDelivery: false, auth: false, sandbox: false, safetyEnvelope: false, traceExport: false
  },
  requiredCapabilities: ["agent_message", "agent_task", "tool_call", "streaming", "multimodal_input", "multimodal_output", "interrupt", "auth_binding", "proof_receipt"]
} as const;

/** ros2 and dds: one /odom message read through rosbridge from the robot node, which publishes it on the graph's DDS. */
function transportProbes(ros: Rosbridge) {
  const readOdom = async () => {
    const odom = await ros.nextMessage("/odom", "nav_msgs/msg/Odometry");
    return { ok: typeof (odom.header as JsonObject | undefined)?.frame_id === "string", summary: "one /odom message arrived from the graph" };
  };
  return { protocolProbes: { ros2: readOdom, dds: readOdom } };
}

/**
 * The declared flags' evidence: each probe calls one client again and judges the robot's answer. The smoke
 * step calls the same clients but passes any call that returns, so it is not evidence (R1-realtime-kits-b).
 * The goal and the stop are held back unless the run has `smoke: { motion: true }`.
 */
function capabilityProbes(clients: OmegaRos2RoboticsBindingOptions): { capabilityProbes: OmegaRoboticsCapabilityProbes } {
  return {
    capabilityProbes: {
      sensorStream: async () => {
        const sample = await clients.sensorSubscriptions![0]!.read();
        return { ok: typeof sample.payload.frame === "string", summary: "one /odom sample with its frame" };
      },
      serviceCall: async () => ({ ok: (await clients.serviceClients![0]!.call()).success === true, summary: "/battery_state answered success" }),
      actionGoal: async () => {
        const answer = await clients.actionClients![0]!.sendGoal({ order: 3 });
        return { ok: answer.result !== null && typeof answer.result === "object", summary: "/navigate_to_pose returned a result" };
      },
      emergencyStop: async () => ({ ok: (await clients.emergencyStop!.stop("conformance probe"))?.success === true, summary: "/emergency_stop answered success" })
    }
  };
}

describe.skipIf(bridge === undefined)("ROS 2 provider against a real ROS 2 Jazzy graph (rosbridge)", () => {
  const ros = bridge!;
  let startX = 0;

  beforeAll(async () => {
    const odom = await ros.nextMessage("/odom", "nav_msgs/msg/Odometry");
    startX = Number((((odom.pose as JsonObject).pose as JsonObject).position as JsonObject).x);
  });
  afterAll(() => ros.close());

  it("the read-only check reads the sensor and calls the service, and never moves the robot", async () => {
    const log: string[] = [];
    const clients = liveClients(ros, log);
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      ...ROBOT,
      bindingOptions: clients,
      smoke: { actionProbeIds: [], emergencyStopProbeIds: [] },
      requiredActionProbes: 0,
      requiredEmergencyStopProbes: 0,
      ...transportProbes(ros),
      ...capabilityProbes(clients)
    });
    const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
    // eslint-disable-next-line no-console
    console.log(`read-only: kit ${kit.status}, ready ${kit.ready}; clients called: ${log.join(", ")}`);
    // No goal and no stop were sent: the goal and stop probes were held back, so those flags have no evidence.
    expect(kit.status).toBe("unverified");
    expect(kit.ready).toBe(false);
    expect(gates["capability_probe:sensorStream"]).toBe("passed");
    expect(gates["capability_probe:serviceCall"]).toBe("passed");
    expect(gates["capability_probe:actionGoal"]).toBe("unverified");
    expect(gates["capability_probe:emergencyStop"]).toBe("unverified");
    expect(gates["protocol_probe:ros2"]).toBe("passed");
    expect(gates.sensor_smoke).toBe("passed");
    expect(gates.service_smoke).toBe("passed");
    expect(gates.action_smoke).toBe("skipped");
    expect(gates.emergency_stop_smoke).toBe("skipped");
    // The smoke step's read and call, then the two probes'.
    expect(log).toEqual(["read /odom", "call /battery_state", "read /odom", "call /battery_state"]);

    const odom = await ros.nextMessage("/odom", "nav_msgs/msg/Odometry");
    expect(Number((((odom.pose as JsonObject).pose as JsonObject).position as JsonObject).x)).toBe(startX);
  }, 60_000);

  it("the full check sends the goal and triggers the stop; the robot moved and counted the stop", async () => {
    const log: string[] = [];
    const before = await ros.callService("/emergency_stop", "std_srvs/srv/Trigger");
    const stopsBefore = Number(/\((\d+) stop/.exec(String(before.message))?.[1]);
    const clients = liveClients(ros, log);
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      ...ROBOT,
      bindingOptions: clients,
      smoke: { motion: true },
      ...transportProbes(ros),
      ...capabilityProbes(clients)
    });
    const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
    const after = await ros.callService("/emergency_stop", "std_srvs/srv/Trigger");
    const stopsAfter = Number(/\((\d+) stop/.exec(String(after.message))?.[1]);
    const odom = await ros.nextMessage("/odom", "nav_msgs/msg/Odometry");
    const x = Number((((odom.pose as JsonObject).pose as JsonObject).position as JsonObject).x);

    // eslint-disable-next-line no-console
    console.log(
      [
        `full: kit ${kit.status}, ready ${kit.ready}`,
        ...kit.report.gates.map((gate) => `  ${gate.id.padEnd(28)} ${gate.status}`),
        `clients called: ${log.join(", ")}`,
        `odometry x moved from ${startX} to ${x}; emergency stops counted by the robot: ${stopsAfter - stopsBefore - 1}`
      ].join("\n")
    );
    expect(kit.status).toBe("passed");
    expect(kit.ready).toBe(true);
    expect(gates.action_smoke).toBe("passed");
    expect(gates.emergency_stop_smoke).toBe("passed");
    expect(gates.no_secret_values).toBe("passed");
    // The smoke step calls each client once, then each capability probe calls its client again.
    expect(log).toEqual([
      "read /odom", "call /battery_state", "goal /navigate_to_pose", "stop /emergency_stop",
      "read /odom", "call /battery_state", "goal /navigate_to_pose", "stop /emergency_stop"
    ]);
    // Two goals of order 3 (the smoke step's and the actionGoal probe's), 0.5 each step.
    expect(x).toBeCloseTo(startX + 3, 5);
    // The kit's two stops reached the robot: two stops between our two direct calls.
    expect(stopsAfter - stopsBefore).toBe(3);
  }, 60_000);

  it("a goal sent to an unserved action fails the action smoke gate", async () => {
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      ...ROBOT,
      bindingOptions: {
        ...liveClients(ros, []),
        actionClients: [{
          id: "navigate",
          action: "/no_such_action",
          goal: { order: 1 },
          sendGoal: (goal) => ros.sendGoal("/no_such_action", "example_interfaces/action/Fibonacci", goal ?? {})
        }]
      },
      smoke: { motion: true }
    });
    const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
    expect(kit.ready).toBe(false);
    expect(gates.action_smoke).toBe("failed");
  }, 60_000);
});
