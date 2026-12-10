// sharedBlockIds pins blocks into the system prompt; a block bound to ownerId "ada" is withheld from
// bob; a namespace that does not match the blocks loads none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./shared-blocks.ts";

test("an empty scopes list also leaves the shared blocks out", async () => {
  const memory = new InMemoryMemoryStore();
  const style = await memory.createBlock({ label: "style", content: "Write times in 24-hour format.", scope: "workspace" });
  const helper = agent({
    name: "Trip helper",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: [], sharedBlockIds: [style.id] }
  });
  const exchanges = [answer("01", "Noted.", { system: "Answer in one sentence." })];
  const { requests } = await withReplay({ exchanges }, () => runAgent(helper, "Hello.", { memory }));
  assert.equal(requests[0]!.view.system, "Answer in one sentence.");
});

test("shared blocks follow the namespace and the run's user", async () => {
  const exchanges = [answer("01", "You fly economy."), answer("02", "I have no cabin noted."), answer("03", "I have no cabin noted.")];
  const { requests } = await withReplay({ exchanges }, main);
  const blockLines = (system: string) => system.split("\n").filter((line) => line.startsWith("- [block:"));

  assert.match(requests[0]!.view.system, /Shared core memory:/);
  assert.deepEqual(blockLines(requests[0]!.view.system).map((line) => line.replace(/^- \[block:[^\]]+\] /, "")), [
    "[workspace/style] (editable) Write times in 24-hour format.",
    "[user/plan] (editable) Ada flies economy on every trip."
  ]);
  assert.equal(blockLines(requests[1]!.view.system).length, 1);
  assert.match(requests[1]!.view.system, /Write times in 24-hour format\./);
  assert.doesNotMatch(requests[1]!.view.system, /economy/);
  assert.equal(
    requests[2]!.view.system,
    "Answer in one sentence.\n\nMemory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory"
  );
});
