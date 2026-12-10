// Per-request options: the JSON-RPC id, extra headers, a policy for one call, and cancellation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./request-options.ts";
import { main as output } from "./request-options-output.ts";

test("request options override the client's for one call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "rpcId: quote-1",
    "basic credentials, enforce for this call: declared_auth_not_satisfied",
    "signature inspected: ok true, signed 0",
    "aborted: AbortError"
  ]);
  const [first, second] = peer.rpc();
  assert.equal(first!.rpcId, "quote-1");
  assert.equal(first!.headers["x-request-id"], "req-1");
  assert.equal(peer.rpc().length, 2, "the enforce call and the aborted call never reached the peer");
  assert.notEqual(second!.rpcId, "quote-1");
  assert.equal(typeof main, "function");
});
