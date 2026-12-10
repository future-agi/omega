// The repair turn: a refused reply goes back to the model with the errors, in the same conversation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main } from "./repair.ts";
import { main as modelView, REPAIR_REPLIES } from "./repair-model-view.ts";

const ENUM_ERROR = '$.category must be one of ["billing","bug","other"]';

test("a refused reply gets one repair turn, whose reply is returned", async () => {
  const { result, requests } = await withReplay({ exchanges: REPAIR_REPLIES }, () => main());

  assert.deepEqual(result, { value: { category: "bug" }, repairs: 1 });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]!.view.messages.map((message) => message.role), ["user", "assistant", "user"]);
  assert.equal(requests[1]!.view.system, requests[0]!.view.system, "the repair turn keeps the contract");
  assert.deepEqual(requests[1]!.body.text, requests[0]!.body.text, "and the native format");
});

test("the page's block shows the conversation of the repair turn", async () => {
  assert.equal((await modelView()).join("\n"), [
    "request 1: gpt-4o-mini",
    "user: The export button does nothing.",
    "",
    "request 2: gpt-4o-mini",
    "user: The export button does nothing.",
    'assistant: {"category":"feature"}',
    `user: Your last reply was rejected: Structured output failed validation: ${ENUM_ERROR}`,
    "Reply again with only the corrected JSON that matches the JSON Schema in your instructions. Do not wrap it in Markdown."
  ].join("\n"));
});

test("when the repair turn's reply is refused too, runJson throws OmegaStructuredOutputError", async () => {
  const exchanges = [reply('{"category":"feature"}', "01"), reply('{"category":"question"}', "02")];
  const { result } = await withReplay({ exchanges }, () => main());
  assert.deepEqual(result, { kind: "validation", errors: [ENUM_ERROR], repairs: 1, lastReply: '{"category":"question"}' });
});

test("maxRepairs: 0 makes one request and throws on its reply", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply('{"category":"feature"}')] }, () => main(undefined, 0));
  assert.equal(requests.length, 1);
  assert.deepEqual(result, { kind: "validation", errors: [ENUM_ERROR], repairs: 0, lastReply: '{"category":"feature"}' });
});
