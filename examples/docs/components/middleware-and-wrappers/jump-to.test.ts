// Both afterModel jumps, replayed with no API key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./jump-to.ts";
import { EXCHANGES, main as noKey } from "./jump-to-no-key.ts";

test('jumpTo "model": the tool does not run and the model is asked again', async () => {
  const { result, requests } = await withReplay({ exchanges: EXCHANGES.model }, () => main("model"));
  assert.equal(requests.length, 2);
  assert.equal(result.toolResults[0]?.ok, false);
  assert.equal(result.toolResults[0]?.metadata?.["runtimeNotRun"], "middleware_model");
  assert.equal(result.content, "Order A-1042 is on its way.");
});

test('jumpTo "tools": the tool runs as if the hook returned nothing', async () => {
  const { result, requests } = await withReplay({ exchanges: EXCHANGES.tools }, () => main("tools"));
  assert.equal(requests.length, 2);
  assert.equal(result.toolResults[0]?.ok, true);
  assert.equal(result.content, "Order A-1042 has shipped.");
});

test("the no-key runner prints what each jump did", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "model: 2 requests, tool middleware_model -> Order A-1042 is on its way.",
    "tools: 2 requests, tool ran -> Order A-1042 has shipped."
  ]);
});
