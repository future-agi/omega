// The fix for `Unknown model vendor 'olama'` when the server has no prefix: a Chat Completions provider pointed at the local
// server. A loopback server stands in for Ollama, so the test never reaches a real one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatServer } from "./chat-server.ts";
import { main } from "./local-model.ts";

test("the provider posts to <baseUrl>/chat/completions with the server's model name and no key", async () => {
  const server = await chatServer("Lisbon is the capital of Portugal.");
  try {
    assert.equal(await main(server.baseUrl), "Lisbon is the capital of Portugal.");
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]!.path, "/v1/chat/completions");
    assert.equal(server.requests[0]!.body.model, "qwen2.5:7b-instruct", "the model name, not the provider id");
    assert.equal(server.requests[0]!.authorization, undefined);
  } finally {
    await server.close();
  }
});
