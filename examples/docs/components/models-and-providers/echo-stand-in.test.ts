// With an echo model registered under the agent's id, the run makes no request at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./echo-stand-in.ts";

test("echoModel(id) stands in for the real model: no request, a fixed reply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  assert.equal(result.content, "Echo: What is the capital of Portugal?");
  assert.equal(requests.length, 0);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["Echo: What is the capital of Portugal?"]);
});
