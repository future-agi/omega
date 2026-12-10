// The wrapper rewrites the system message from the run's metadata and picks the provider by plan:
// the replay checks the system prompt each vendor received and which vendor it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./dynamic-prompt.ts";
import { main as noKey } from "./dynamic-prompt-no-key.ts";

test("each customer's request goes to its plan's vendor with its language in the prompt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "standard: It ships Tuesday.",
    '  sent to api.openai.com, system: "Help with orders.\\nAnswer in English."',
    "premium: Elle part mardi.",
    '  sent to api.anthropic.com, system: "Help with orders.\\nAnswer in French."'
  ]);
});

test("the transcript keeps the agent's own instructions: only the outgoing request changes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: "It ships Tuesday." })] },
    () => main({ plan: "standard", language: "English" })
  );
  const system = result.messages.find((message) => message.role === "system");
  assert.equal(system?.content, "Help with orders.");
});
