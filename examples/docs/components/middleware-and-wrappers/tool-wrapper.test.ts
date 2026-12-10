// The model sees one successful call; the wrapper made three attempts. With more failures than
// attempts, the model sees the last error as a failed tool result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./tool-wrapper.ts";
import { RECORDED, checkStock, main as noKey } from "./tool-wrapper-no-key.ts";

test("two failures are absorbed: one tool result, ok, after three attempts", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main(2));
  assert.equal(result.calls, 3);
  assert.equal(result.result.toolResults.length, 1);
  assert.equal(result.result.toolResults[0]!.ok, true);
  assert.equal(requests[1]!.view.toolResults.length, 1);
});

test("three failures exhaust the wrapper: the model reads the last error", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(
    {
      exchanges: [
        checkStock,
        replyExchange(MODELS.openai, { id: "02", text: "I could not check stock right now." }, {
          toolResultIncludes: ["inventory service timed out"]
        })
      ]
    },
    () => main(3)
  );
  assert.equal(result.calls, 3);
  assert.equal(result.result.toolResults[0]!.ok, false);
  assert.match(requests[1]!.view.toolResults[0]!.output, /inventory service timed out/);
});

test("the no-key runner prints the attempts and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "attempts: 3, tool result: ok",
    "answer: Yes, 12 units of SKU-19 are in stock."
  ]);
});
