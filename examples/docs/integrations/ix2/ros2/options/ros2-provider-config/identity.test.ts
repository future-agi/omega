// The identity fields and their defaults, as the descriptor records them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("defaults fill every identity field, and the named robot keeps what it was given", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { defaults, named } = await main();
  assert.equal(defaults.id, "omega-ros2-provider");
  assert.equal(named.id, "turtlebot4");
  assert.equal(named.adapter.descriptor.metadata?.rosDomainIdEnv, "TB4_ROS_DOMAIN_ID");
  assert.equal(named.adapter.descriptor.metadata?.rosDomainId, "7", "a number is stored as a string");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "omega-ros2-provider / Omega ROS2 provider / ros2",
    "  robot -, runtime ros2-node, endpoint -",
    "  namespace /, domain -",
    "  requiredEnv ROS_DOMAIN_ID",
    "turtlebot4 / Warehouse TurtleBot 4 / acme-ros2",
    "  robot tb4-01, runtime ros2-humble, endpoint ros2://tb4-01.local",
    "  namespace /tb4, domain 7",
    "  requiredEnv TB4_ROS_DOMAIN_ID"
  ]);
});
