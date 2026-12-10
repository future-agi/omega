// ROS 2 page, set up: wrap the robot's ROS 2 clients as the four kinds of client the provider binds.
// `TurtleBotNode` stands for your own ROS 2 code (for example an rclnodejs node); the tests pass a
// stand-in that answers like a TurtleBot 4 and logs every command it receives.
import type { JsonObject } from "@omega/core";
import type { OmegaRos2RoboticsBindingOptions } from "@omega/robotics-ros2-provider";

/** Your ROS 2 node: the latest odometry, service calls and action goals. */
export interface TurtleBotNode {
  latestOdometry(): Promise<{ x: number; y: number; theta: number }>;
  callService(service: string, request?: JsonObject): Promise<JsonObject>;
  sendGoal(action: string, goal: JsonObject): Promise<JsonObject>;
}

export function turtlebotClients(node: TurtleBotNode): OmegaRos2RoboticsBindingOptions {
  return {
    sensorSubscriptions: [
      {
        id: "odom",
        topic: "/odom",
        modality: "event",
        read: async () => ({ payload: await node.latestOdometry() }) // (1)
      }
    ],
    serviceClients: [
      {
        id: "battery",
        service: "/battery_state",
        call: (request) => node.callService("/battery_state", request)
      }
    ],
    actionClients: [
      {
        id: "navigate",
        action: "/navigate_to_pose",
        goal: { x: 2, y: 3 }, // (2)
        sendGoal: (goal) => node.sendGoal("/navigate_to_pose", goal ?? {})
      }
    ],
    emergencyStop: {
      id: "estop",
      service: "/emergency_stop",
      stop: (reason) => node.callService("/emergency_stop", { reason: reason ?? "" }) // (3)
    }
  };
}
