// Test helper for the ROS 2 page: a stand-in for a TurtleBot 4 node. It answers the calls the wrapped
// clients make and logs every command, so a test can see exactly what a conformance run did to the
// robot. Nothing here talks to ROS 2.
import type { JsonObject } from "@omega/core";
import type { TurtleBotNode } from "./wrap-clients.ts";

export interface StandInRobot extends TurtleBotNode {
  /** Every command, in order: `read /odom`, `call /battery_state`, `goal /navigate_to_pose`, … */
  readonly log: string[];
  /** Whether the robot was asked to move or stop. */
  moved(): boolean;
}

/** A stand-in robot. `failing` names services or actions that throw, to show a failed probe. */
export function standInRobot({ failing = [] as string[] } = {}): StandInRobot {
  const log: string[] = [];
  const fail = (route: string) => {
    if (failing.includes(route)) throw new Error(`${route} did not answer`);
  };
  return {
    log,
    moved: () => log.some((line) => line.startsWith("goal ") || /^call \/\S*stop/.test(line)),
    async latestOdometry() {
      log.push("read /odom");
      fail("/odom");
      return { x: 1.5, y: 0.2, theta: 0.1 };
    },
    async callService(service: string, request?: JsonObject): Promise<JsonObject> {
      log.push(`call ${service}${request && Object.keys(request).length > 0 ? ` ${JSON.stringify(request)}` : ""}`);
      fail(service);
      if (service.includes("stop")) return { stopped: true };
      return { percent: 87, charging: false };
    },
    async sendGoal(action: string, goal: JsonObject): Promise<JsonObject> {
      log.push(`goal ${action} ${JSON.stringify(goal)}`);
      fail(action);
      return { accepted: true };
    }
  };
}
