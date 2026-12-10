// The keyless test `omega hub check` runs: the answer streams, the cancel waits for the customer, an
// edited approval changes what runs, and a refusal keeps the order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cancelled } from "./agent.ts";
import { demo } from "./main.ts";
import { createShopServer } from "./server.ts";

test("the shop server constructs with a live streaming model and default retries", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("construction must not call the provider"));
  const previousEnv = process.env;
  try {
    // NODE_TEST_CONTEXT would force the scripted model. Use only the local model settings,
    // without a retry override or any credentials inherited from the host.
    process.env = {
      OMEGA_LIVE_MODEL: "openai-compatible:local-test",
      OMEGA_LIVE_BASE_URL: "http://localhost:11434/v1"
    };
    const server = createShopServer();
    assert.equal(server.listening, false);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    process.env = previousEnv;
  }
});

test("the cancel runs only after the customer approves, with the edited refund", async () => {
  const { lines, approvals, cancel, refused } = await demo();
  assert.equal(approvals.length, 1);
  assert.deepEqual(cancelled, ["A-1042 store_credit"]);
  assert.ok(cancel.some((entry) => entry.event === "delta"));
  assert.match(lines.join("\n"), /is cancelled, and \$42\.00 is on its way as store credit/);
  assert.match(lines.join("\n"), /Order A-1043 stays as it is/);
  assert.ok(refused.some((entry) => entry.event === "approval"));
});
