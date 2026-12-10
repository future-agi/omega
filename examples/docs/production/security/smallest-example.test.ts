// The destructive call is refused, the model is told why, and the tool body never runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { closed, main } from "./smallest-example.ts";
import { RECORDED, main as noKey } from "./smallest-example-no-key.ts";

test("no approval handler: the destructive call is refused and the model sees the refusal", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(closed, []);
  const call = result.toolResults[0]!;
  assert.equal(call.ok, false);
  assert.equal(call.error, "Tool approval is required, but no approval handler is configured.");
  assert.match(requests[1]!.view.toolResults[0]!.output, /no approval handler is configured/);
  assert.equal(result.content, "I can't close accounts without approval.");
});

test("the output script prints the refusal and the count", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "close_account: Tool approval is required, but no approval handler is configured.",
    "accounts closed: 0"
  ]);
});
