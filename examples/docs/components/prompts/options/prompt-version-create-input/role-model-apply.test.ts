// role and model on a version, and what applying it changes on the agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryPromptRegistry } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./role-model-apply.ts";

test("applying a version sets the instructions, switches the model, and records the version on the spec", async () => {
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.anthropic, { text: "billing" })] }, main);

  assert.equal(result.version.role, "system");
  assert.equal(result.spec.instructions, "Classify the ticket. Reply with one word: billing, bug or other.");
  assert.equal(result.spec.model, "anthropic:claude-sonnet-4-6");
  assert.equal(result.spec.version, "2026-09", "the label becomes the agent's version");
  assert.deepEqual(result.spec.metadata, {
    promptVersionId: result.version.id,
    promptId: "support-triage",
    promptFingerprint: result.version.fingerprint
  });
  assert.equal(requests[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[0]!.view.system, result.spec.instructions);
});

test("an unknown role is refused", async () => {
  const prompts = new InMemoryPromptRegistry();
  await assert.rejects(
    prompts.createVersion({ name: "x", template: "x", role: "tool" as never }),
    { message: "Unsupported prompt role: tool" }
  );
});
