// Each prefix owns its own keys on the shared server, and each store sees only its own records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRedisStandIn } from "../../redis-stand-in.ts";
import { main } from "./key-prefix.ts";

test("keyPrefix separates tenants on one server", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const seen = await main({ port: server.port });
  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...server.databases.get(0)!.keys()].sort(), ["acme:records", "acme:seq", "globex:records", "globex:seq"]);
});
