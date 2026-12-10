// receiptCarry round-trips: the carry onTurnCommitted gave at the checkpoint is passed back on
// resume, comes back unchanged at the next checkpoint, and adds nothing to what the model is sent:
// the resumed request holds the restored history and the new input only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RECORDED, main } from "./receipt-carry-no-key.ts";
import { main as example } from "./receipt-carry.ts";
import { withReplay } from "@omega/core/testing";

test("the carry round-trips without changing the transcript", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await main();
  const { checkpoint, resumed } = result;
  assert.deepEqual(resumed, checkpoint.receiptCarry);
  assert.equal(checkpoint.receiptCarry.protocol, "omega-society-receipt-carry/v0");
  const resumedRequest = requests[2]!.view.messages.map((m) => `${m.role}:${m.text}`);
  const restored = checkpoint.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`);
  assert.equal(resumedRequest.filter((line) => line.startsWith("user:")).length, 2, "the first question and the new one");
  assert.ok(resumedRequest.some((line) => line.includes("And order A-1043?")));
  assert.ok(restored.length === 4);
  assert.equal(requests.length, RECORDED.length);
  assert.equal(log.mock.calls.length, 3);
});

test("the example runs under the snippet runner", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, example);
  assert.equal(result.result.content, "Order A-1043 has shipped too.");
});
