// adversarialVerify: the refuted first answer is not returned; the flaw is sent back to the agent,
// and the second answer, which the verifier accepts, is the result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./adversarial-verify.ts";
import { RECORDED, main as noKey } from "./adversarial-verify-no-key.ts";

test("a refuted answer goes back to the agent with the flaw", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.content, "391");
  assert.equal(requests.length, 4);
  const retry = requests[2]!.view.messages.map((m) => m.text).join("\n");
  assert.match(retry, /\[ADVERSARIAL-VERIFY\]/);
  assert.match(retry, /17 \* 23 is 391/);
});

test("the no-key runner prints the accepted answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["answer: 391"]);
});
