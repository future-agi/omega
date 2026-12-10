// A throwing renderer inside the try/catch leaves the run intact; the same error thrown straight out
// of the callback rejects the run with it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./safe-handler.ts";

const reply = () => replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." });
const boom = () => { throw new Error("screen gone"); };

test("caught inside the callback: the run completes", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const { result } = await withReplay({ exchanges: [reply()] }, () => main(boom));
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.ok(errors.mock.callCount() > 0);
});

test("thrown out of the callback: the run rejects with that error", async () => {
  await assert.rejects(
    withReplay({ exchanges: [reply()] }, () => runAgent(
      { name: "Helper", instructions: "Answer.", model: MODELS.openai }, "hi",
      { run: { onModelStreamEvent: boom } }
    )),
    { message: "screen gone" }
  );
});
