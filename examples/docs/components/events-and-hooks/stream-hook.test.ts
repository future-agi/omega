// app.run passes onModelStreamEvent to the runtime: the handler sees the tool call and the streamed
// text, each tagged with its turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./stream-hook.ts";
import { RECORDED, main as noKey } from "./stream-hook-no-key.ts";

const EXPECTED = ["turn 0: calls lookup_order", "turn 1: Order A-1042 has shipped."];

test("the handler sees the tool call on turn 0 and the answer text on turn 1", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result, EXPECTED);
  assert.ok(requests.every((request) => request.view.stream));
});

test("the no-key runner prints the two lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
