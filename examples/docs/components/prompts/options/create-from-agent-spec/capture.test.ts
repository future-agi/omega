// createPromptVersionFromAgentSpec: what it captures, and what its options change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./capture.ts";

test("the input carries the agent's instructions, model and version, and a summary of the agent", async () => {
  const { input, custom, captured } = await main();

  assert.equal(input.promptId, "agent:triage:instructions");
  assert.equal(input.name, "Triage instructions");
  assert.equal(input.role, "system");
  assert.equal(input.template, "Classify the ticket as billing, bug or other.");
  assert.equal(input.model, "openai:gpt-4o-mini");
  assert.equal(input.label, "2026-09", "the agent's version is the default label");
  assert.equal(input.authorId, "ana");
  assert.deepEqual(input.tags, ["agent-instructions", "release"]);
  assert.deepEqual(input.metadata, {
    reviewTicket: "OPS-12",
    agentId: "triage",
    agentVersion: "2026-09",
    modalities: [],
    tools: ["lookup_order"],
    skills: [],
    handoffs: [],
    memoryEnabled: false,
    memoryScopes: [],
    learningMode: null,
    sandboxMode: "none"
  });
  assert.deepEqual([custom.promptId, custom.label], ["support-triage", "baseline"]);
  assert.equal(captured.version, 1);
});
