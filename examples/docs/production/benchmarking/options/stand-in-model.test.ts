// The stand-in model plays its replies in order, repeats the last one, and keeps every request.
import assert from "node:assert/strict";
import type { Message, ModelRequest } from "@omega/core";
import { test } from "node:test";
import { done, standInModel, writeFileCall, writeThenAnswer } from "./stand-in-model.ts";

const requestWith = (messages: Message[]): ModelRequest => ({
  agent: { id: "a", name: "A", instructions: "", model: "local-model" },
  messages,
  tools: [],
  modalities: ["text"]
});

test("replies in order, then the last one again, recording each request", async () => {
  const model = standInModel([writeFileCall, done], { billing: "free" });
  const request = requestWith([]);
  const replies = [await model.generate(request), await model.generate(request), await model.generate(request)];
  assert.deepEqual(replies.map((reply) => reply.content), ["", "Done.", "Done."]);
  assert.equal(model.requests.length, 3);
  assert.deepEqual([model.id, model.billing], ["local-model", "free"]);
});

test("writeThenAnswer asks for a write until a tool result is in the conversation", async () => {
  const model = writeThenAnswer();
  const first = await model.generate(requestWith([{ role: "user", content: "go" }]));
  const second = await model.generate(
    requestWith([{ role: "user", content: "go" }, { role: "tool", content: "{}", toolCallId: "call-1", name: "file_write" }])
  );
  assert.deepEqual([first.toolCalls?.[0]?.name, second.content], ["file_write", "Done."]);
  assert.equal(model.requests.length, 2);
});
