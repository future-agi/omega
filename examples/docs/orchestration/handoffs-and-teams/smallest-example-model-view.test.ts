// Pins the "What the model sees" block: triage sees omega_handoff; billing sees its own instructions,
// only the ask tools, the carried user turn, the handoff input and the paired handoff tool result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-model-view.ts";

test("what each model request contained", async () => {
  assert.deepEqual(await main(), [
    "request 1",
    "system: Hand billing questions to billing. Answer anything else yourself.",
    "tools: ask_agent, ask_agent_result, omega_handoff",
    "user: I was charged twice for March.",
    "",
    "request 2",
    "system: Answer billing questions in one sentence.",
    "tools: ask_agent, ask_agent_result",
    "user: I was charged twice for March.",
    "user: Continue this task. Handoff context: Duplicate charge in March.\n\nOriginal request: I was charged twice for March.",
    'tool result call_01: {"ok":true,"handoff":{"toAgentId":"billing","reason":"Duplicate charge in March."}}'
  ]);
});
