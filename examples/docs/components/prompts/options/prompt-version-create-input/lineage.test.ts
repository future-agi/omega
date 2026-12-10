// promptId, name, previousVersionId, label, authorId, tags and metadata.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryPromptRegistry } from "@omega/core";
import { main } from "./lineage.ts";

test("versions are numbered per promptId, and a version names the one it follows", async () => {
  const { byName, v1, v2, v3 } = await main();

  assert.equal(byName.promptId, "prompt_support-triage", "no promptId: derived from the name");
  assert.equal(byName.version, 1, "a different prompt from support-triage");
  assert.deepEqual([v1.version, v2.version, v3.version], [1, 2, 3]);
  assert.equal(v1.previousVersionId, undefined);
  assert.equal(v2.previousVersionId, v1.id, "previousVersionId defaults to the latest version");
  assert.equal(v3.previousVersionId, v1.id, "an explicit previousVersionId records a rollback");
  assert.deepEqual([v1.label, v1.authorId, v1.tags, v1.metadata], ["2026-09", "ana", ["release"], { reviewTicket: "OPS-12" }]);
  assert.notEqual(v3.fingerprint, v1.fingerprint, "same template, but tags and metadata are part of the fingerprint");
});

test("a version without promptId joins the prompt that holds its name, else gets prompt_<slug>", async () => {
  const registry = new InMemoryPromptRegistry();
  await registry.createVersion({ promptId: "support-triage", name: "Support triage", template: "Triage {{ticket}}." });
  const byName = await registry.createVersion({ name: "Support triage", template: "Triage {{ticket}} politely." });
  assert.equal(byName.promptId, "support-triage");
  assert.equal(byName.version, 2, "version 2 of the same prompt");
  const fresh = await registry.createVersion({ name: "Other prompt", template: "Hi." });
  assert.equal(fresh.promptId, "prompt_other-prompt");
  assert.equal(fresh.version, 1);
});

test("name and template are required", async () => {
  const prompts = new InMemoryPromptRegistry();
  await assert.rejects(prompts.createVersion({ name: "  ", template: "x" }), { message: "Prompt name is required." });
  await assert.rejects(prompts.createVersion({ name: "x", template: " " }), { message: "Prompt template is required." });
});
