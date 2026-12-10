// The runtime prefers stream() when it exists: the deltas reach the callback, and the result is the
// collected text. With streaming "off" it calls generate() instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { main, typist } from "./own-stream.ts";

test("deltas reach the callback word by word", async () => {
  const pieces: string[] = [];
  const result = await main((text) => pieces.push(text));
  assert.deepEqual(pieces, ["You", " said:", " hello", " streaming", " world"]);
  assert.equal(result.content, "You said: hello streaming world");
});

test("with streaming off, generate() answers and no events arrive", async () => {
  const kinds: string[] = [];
  const result = await runAgent({ name: "E", instructions: "Repeat.", model: typist.id }, "hi", {
    providers: [typist], streaming: "off", run: { onModelStreamEvent: (event) => { kinds.push(event.kind); } }
  });
  assert.equal(result.content, "You said: hi");
  assert.deepEqual(kinds, []);
});

test("how collected events become the call's response", async () => {
  const { collectModelStream } = await import("@omega/core");
  // Deltas win over the completed event's content; usage comes from the completed event.
  const both = await collectModelStream([
    { kind: "model.stream.delta", content: "Lis" },
    { kind: "model.stream.delta", content: "bon." },
    { kind: "model.stream.completed", response: { content: "ignored", usage: { outputTokens: 2 } } }
  ]);
  assert.equal(both.content, "Lisbon.");
  assert.deepEqual(both.usage, { outputTokens: 2 });

  // With no deltas, the completed event's content is the answer.
  const completedOnly = await collectModelStream([{ kind: "model.stream.completed", response: { content: "Lisbon." } }]);
  assert.equal(completedOnly.content, "Lisbon.");

  // A tool call sent as an event and again in the completed response is kept once, by id.
  const call = { id: "call_1", name: "lookup", arguments: { q: "x" } };
  const calls = await collectModelStream([
    { kind: "model.stream.tool_call", toolCall: call },
    { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } }
  ]);
  assert.deepEqual(calls.toolCalls, [call]);

  // A failed event fails the call, after the remaining events are read.
  await assert.rejects(
    collectModelStream([{ kind: "model.stream.failed", error: "upstream closed" }, { kind: "model.stream.delta", content: "x" }]),
    { message: "upstream closed" }
  );
});
