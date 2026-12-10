// An injected client carries every command, from the sequence read at open onwards, and `redis`
// is ignored when `client` is set (port 1 would refuse a connection).
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRedisStandIn } from "../../redis-stand-in.ts";
import { main } from "./client.ts";

test("the store sends every command through the injected client", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const { sent, hits } = await main(server.port);
  assert.deepEqual(sent, ["HGETALL", "HSET", "HSET", "HGETALL"]);
  assert.equal(hits[0]?.record.content, "Staging restarts at 02:00 UTC.");
});
