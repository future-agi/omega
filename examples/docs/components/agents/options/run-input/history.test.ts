// RunInput `history`: earlier turns go between the system message and the new input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./history.ts";

test("the model receives the history before the new input", async () => {
  const { result, requests } = await withReplay({ exchanges: [answer("You mentioned order A-1042.")] }, main);

  assert.equal(requests[0]!.view.system, "Answer briefly.");
  assert.deepEqual(requests[0]!.view.messages, [
    { role: "user", text: "My order number is A-1042." },
    { role: "assistant", text: "Thanks, I have noted order A-1042." },
    { role: "user", text: "Which order did I mention?" }
  ]);
  assert.equal(result.content, "You mentioned order A-1042.");
});
