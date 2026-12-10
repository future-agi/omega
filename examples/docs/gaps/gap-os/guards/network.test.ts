// The network isolation advisory, keyless: the real classifier over three command results.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL } from "@omega/core";
import { main } from "./network.ts";

test("only a failed command with a resolver signature gets the advisory", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const shown = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "curl, no DNS: advisory could not resolve host",
    "curl, HTTP 404: advisory none",
    "slow download: advisory none"
  ]);
  const note = (shown["curl, no DNS"] as { networkIsolation?: { protocol: string; requiredStrategyChange: string } })
    .networkIsolation;
  assert.equal(note?.protocol, OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL);
  assert.match(note?.requiredStrategyChange ?? "", /Stop issuing network commands in this shell/);
  assert.ok(!("networkIsolation" in shown["slow download"]!), "a timeout never earns the advisory");
});
