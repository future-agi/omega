/**
 * Cookbook 10: a prompt-versioned agent. Its instructions live in a prompt registry file, with a
 * version history you can diff, pin and roll back, from code or with `omega prompt` on the CLI.
 *
 * The recipe captures the agent's shipped instructions as version 1, publishes an edited version 2,
 * diffs them, runs the agent on the latest version, then rolls back to version 1 by id. The user
 * message comes from a second prompt with {{variables}}. Everything is stored in one JSON file, in the
 * same format the CLI reads and writes, so `omega prompt list --store <file>` shows the same history.
 *
 * Keyless by default: a scripted model plays the LLM and follows whichever instructions it is shown.
 * With OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) it runs on Gemini through Vertex AI: two calls.
 *
 *     node examples/cookbook/10-prompt-versioned-agent/index.mjs [--store path/to/prompts.json]
 */
import { join } from "node:path";
import {
  FilePromptRegistry,
  agent,
  applyPromptVersionToAgentSpec,
  createPromptVersionFromAgentSpec,
  diffPromptVersions,
  renderPromptVersion,
  runAgent
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const PROMPT_ID = "support-triage";
export const MESSAGE_PROMPT_ID = "ticket-message";

// 1. The model and the agent as it ships today. The scripted model follows the instructions it is
//    shown: one word when told to, a sentence otherwise. A live model reads the same instructions.
const triageReply = (request) => {
  const system = request.messages.find((message) => message.role === "system").content;
  return /exactly one word/.test(system) ? "billing" : "Billing should take this one: the customer was charged twice.";
};

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-triage", turns: [triageReply, triageReply] }, maxCalls: 2 });
}

export function triageAgent(model) {
  return agent({
    id: "support-triage",
    name: "Support triage",
    instructions: "You triage support tickets. Say which team should handle the ticket and why, in one sentence.",
    model: model.id
  });
}

// 2. Publish versions. Version 1 is captured from the agent's spec, so the history starts with what
//    is running. Version 2 reuses that input and changes only the template, so the diff is one line.
export async function publishInstructions(registry, spec) {
  const captured = createPromptVersionFromAgentSpec(spec, { promptId: PROMPT_ID, tags: ["release"] });
  const v1 = await registry.createVersion(captured);
  const v2 = await registry.createVersion({
    ...captured,
    template: "You triage support tickets. Reply with exactly one word: billing, bug or other."
  });
  return { v1, v2 };
}

// 3. A second prompt for the user message. {{placeholders}} become variables; `plan` has a default,
//    and `ticket` has none, so rendering without a ticket throws.
export async function publishMessageTemplate(registry) {
  return registry.createVersion({
    promptId: MESSAGE_PROMPT_ID,
    name: "Ticket message",
    role: "user",
    template: "Ticket from a {{plan}} customer:\n{{ticket}}",
    variables: [{ name: "plan", defaultValue: "free" }]
  });
}

// 4. Run on a chosen version: the latest by default, or any version by id (a pin or a rollback).
//    applyPromptVersionToAgentSpec swaps the instructions in and records the version on the spec.
export async function triage({ model, registry, ticket, plan, versionId }) {
  const version = versionId !== undefined ? await registry.getVersion(versionId) : await registry.latestVersion(PROMPT_ID);
  const spec = applyPromptVersionToAgentSpec(triageAgent(model).spec, version);
  const message = renderPromptVersion(await registry.latestVersion(MESSAGE_PROMPT_ID), {
    ticket,
    ...(plan !== undefined ? { plan } : {})
  });
  const result = await runAgent({ spec, tools: [] }, message.rendered, { providers: [model] });
  return { answer: result.content, version: version.version, versionId: spec.metadata.promptVersionId, message };
}

function storeFromArgs(argv) {
  const at = argv.indexOf("--store");
  return at === -1 ? join(tempDir("omega-prompts-"), "prompts.json") : argv[at + 1];
}

if (isMain(import.meta.url)) {
  const registry = new FilePromptRegistry(storeFromArgs(process.argv));
  const model = createModel();
  const { v1, v2 } = await publishInstructions(registry, triageAgent(model).spec);
  await publishMessageTemplate(registry);
  console.log(`published ${PROMPT_ID} v${v1.version} ${v1.id} and v${v2.version} ${v2.id}`);
  const diff = diffPromptVersions(v1, v2);
  console.log(`diff v${v1.version} -> v${v2.version}: ${diff.changes.map((change) => `${change.status} ${change.path}`).join(", ")}`);

  const ticket = "I was charged twice this month.";
  const latest = await triage({ model, registry, ticket });
  console.log(`latest (v${latest.version}): ${latest.answer}`);
  const rolledBack = await triage({ model, registry, ticket, versionId: v1.id });
  console.log(`rolled back (v${rolledBack.version}): ${rolledBack.answer}`);
}
