// `instructions` is the system message; `model` picks the vendor; no model means the offline echo model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./instructions-and-model.ts";

test("the model string routes to its vendor, and an omitted model answers offline with echo", async () => {
  const exchanges = [answer("It has shipped."), replyExchange(MODELS.anthropic, { text: "It has shipped." })];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(requests.map((r) => r.url), ["https://api.openai.com/v1/responses", "https://api.anthropic.com/v1/messages"]);
  assert.deepEqual(requests.map((r) => r.view.system), [
    "Answer order questions in one sentence.",
    "Answer order questions in one sentence."
  ]);
  assert.equal(result.onOpenAI.content, "It has shipped.");
  assert.equal(result.onAnthropic.content, "It has shipped.");
  assert.equal(result.offline.content, "Echo: Where is order A-1042?", "echo makes no request");
});
