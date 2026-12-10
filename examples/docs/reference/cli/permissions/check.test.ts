// Reference page `omega permissions`: the printed commands run against the built CLI, and every exit code is
// the one the page lists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

test("permissions commands print the documented lines and exit codes", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  const text = lines.join("\n");
  const exits = lines.filter((line) => line.startsWith("exit ")).join(",");
  assert.equal(exits, "exit 0,exit 0,exit 0,exit 0,exit 1,exit 0,exit 0,exit 0,exit 0,exit 0,exit 1");
  assert.match(text, /\$ omega permissions list --permission-store \.omega\/approve\.json --status expired --request-ttl-ms 1\nTool permission queue: \.omega\/approve\.json\nRequests: 1\n- <request-id> status=expired/);
  assert.match(text, /\$ omega permissions list --permission-store \.omega\/approve\.json --status pending\nTool permission queue: \.omega\/approve\.json\nRequests: 1\n- <request-id> status=pending/);
  assert.match(text, /Permission request is already resolved: <request-id>\nexit 1/);
  assert.match(text, /Permission request not found: no-such-request\nexit 1/);
  assert.match(text, /Status: revoked/);
  assert.match(text, /Grants: 0\nexit 0\n\n\$ omega permissions reject/);
});
