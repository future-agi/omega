// The keyless test `omega hub check` runs: the answer streams, the cancel waits for the customer, an
// edited approval changes what runs, and a refusal keeps the order.
import assert from "node:assert/strict";
import { connect, type AddressInfo } from "node:net";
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

/** Sends `bytes` as they stand; gives what came back. With `leave`, the client goes away after them. */
function exchange(port: number, bytes: string, leave = false): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes, () => leave && setTimeout(() => socket.resetAndDestroy(), 50)));
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => setTimeout(() => resolve(text), 50));
  });
}

test("a client that goes away in the middle and an address that cannot be read cost the server nothing", async () => {
  const server = createShopServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await exchange(port, `POST /chat HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\n{"half`, true);
    assert.match(await exchange(port, "GET // HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 400 /);
    assert.match(await exchange(port, "GET /nowhere HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 404 /);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
