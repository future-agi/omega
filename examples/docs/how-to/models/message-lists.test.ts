// The message list example: tool turns are filtered out, same-author runs merge, and both vendor bodies
// are built from the tidy list. The stand-in client records the bodies; nothing is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conversation, main, recorder, tidy } from "./message-lists.ts";

test("tidy removes the tool exchange and merges the user turns", { timeout: 60_000 }, () => {
  const messages = tidy(conversation);
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant"]);
  assert.equal(messages[1]!.content, "Hello.\nCan you check order 17?");
  assert.equal(messages[2]!.content, "Checking.\nOrder 17 shipped.");
  assert.equal(conversation.length, 6, "the input is not changed");
});

test("the recorded bodies are the OpenAI and Anthropic shapes", { timeout: 60_000 }, (t) => {
  const log = t.mock.method(console, "log", () => {});
  const client = main(recorder());
  const [openai, anthropic] = client.requests;
  assert.deepEqual((openai!.body as { messages: unknown[] }).messages[0], { role: "system", content: "Answer in one sentence." });
  assert.equal((anthropic!.body as { system: string }).system, "Answer in one sentence.");
  assert.deepEqual((anthropic!.body as { messages: Array<{ content: unknown }> }).messages[0]!.content, [{ type: "text", text: "Hello.\nCan you check order 17?" }]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "kept 3 of 6 messages, about 30 tokens",
    "openai: system, user, assistant",
    "anthropic: user, assistant"
  ]);
});
