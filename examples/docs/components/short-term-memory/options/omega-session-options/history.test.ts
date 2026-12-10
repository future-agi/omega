// history's effect on the request: per call it is sent between the system prompt and the new turn;
// on app.session() it is dropped; a system message inside it is sent as a second copy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./history.ts";

test("history applies per call, is ignored on the session, and must not carry the system message", async () => {
  const exchanges = [
    replyExchange(MODELS.openai, { id: "01", text: "Your name is Ada." }),
    replyExchange(MODELS.openai, { id: "02", text: "I don't know your name." }),
    replyExchange(MODELS.openai, { id: "03", text: "Your name is Ada." })
  ];
  const { requests } = await withReplay({ exchanges }, main);
  const said = (n: number) => requests[n]!.view.messages.map((m) => `${m.role}: ${m.text}`);

  assert.deepEqual(said(0), [
    "user: My name is Ada.",
    "assistant: Nice to meet you, Ada.",
    "user: What is my name?"
  ]);
  assert.deepEqual(said(1), ["user: What is my name?"]);
  // perCall.messages starts with the system message; OpenAI's Responses API folds every system
  // message into `instructions`, so the instructions arrive twice.
  assert.equal(requests[2]!.view.system, "Answer briefly.\n\nAnswer briefly.");
});
