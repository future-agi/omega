// An injected client carries every command; `mongo` is ignored when `client` is set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMongoStandIn } from "../../mongodb-stand-in.ts";
import { main } from "./client.ts";

test("the store sends every command through the injected client", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  const { sent, hits } = await main(server.port);
  assert.deepEqual(sent, ["omega_memory.find", "omega_memory.update", "omega_memory.find"]);
  assert.equal(hits[0]?.record.content, "The VPN rotates keys every 90 days.");
});
