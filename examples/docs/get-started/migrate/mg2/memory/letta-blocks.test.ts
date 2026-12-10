// Letta memory blocks -> store blocks + sharedBlockIds: both blocks are in the system prompt for the
// owner, the human block is withheld from another user, and a read-only block refuses new content.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, runAgent } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./letta-blocks.ts";

const MODEL = "openai:gpt-4o-mini";

test("the blocks reach the owner's run, and only the owner's", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [replyExchange(MODEL, { id: "01", text: "You are Chad, and you like vibe coding." })];
  const { result, requests } = await withReplay({ exchanges }, main);

  const system = requests[0]!.view.system;
  assert.match(system, /^Answer in one sentence\./);
  assert.match(system, /Shared core memory:/);
  assert.match(system, /\[user\/human\] \(editable\) The human's name is Chad\. They like vibe coding\./);
  assert.match(system, /\[agent\/persona\] \(read-only\) My name is Sam, a helpful assistant\./);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["You are Chad, and you like vibe coding."]]);

  const { memory, human, persona } = result;
  const sam = agent({
    name: "Sam", instructions: "Answer in one sentence.", model: MODEL, tools: [],
    memory: { enabled: true, scopes: ["session"], sharedBlockIds: [human.id, persona.id] }
  });
  const other = await withReplay({ exchanges: [replyExchange(MODEL, { id: "02", text: "Not much." })] }, () =>
    runAgent(sam, "What do you know about me?", { memory, run: { userId: "dana" } })
  );
  assert.doesNotMatch(other.requests[0]!.view.system, /Chad/);
  assert.match(other.requests[0]!.view.system, /My name is Sam/);

  await assert.rejects(memory.updateBlock(persona.id, { content: "My name is Max." }), /read.?only/i);
  const updated = await memory.updateBlock(human.id, { content: "The human's name is Chad. They like Rust." });
  assert.equal(updated.content, "The human's name is Chad. They like Rust.");
});
