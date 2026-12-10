// How-to "Version prompts": keep an agent's instructions as numbered versions in a file, run the
// latest or a pinned one, and roll back by pinning an older id. `omega prompt` reads the same file.
import {
  FilePromptRegistry,
  agent,
  applyPromptVersionToAgentSpec,
  createPromptVersionFromAgentSpec,
  runAgent
} from "@omega/core";

export const triage = agent({
  id: "support-triage",
  name: "Support triage",
  instructions: "Say which team should handle the ticket and why, in one sentence.",
  model: "openai:gpt-4o-mini"
});

export async function captureCurrent(store = ".omega/prompts.json") {
  const prompts = new FilePromptRegistry(store); // (1)
  return prompts.createVersion(
    createPromptVersionFromAgentSpec(triage.spec, { promptId: "support-triage" }) // (2)
  );
}

export async function publishEdit(store = ".omega/prompts.json") {
  const prompts = new FilePromptRegistry(store);
  return prompts.createVersion({
    ...createPromptVersionFromAgentSpec(triage.spec, { promptId: "support-triage" }), // (1)
    template: "Reply with exactly one word: billing, bug or other." // (2)
  });
}

export async function main(store = ".omega/prompts.json", pinned = process.env.PROMPT_VERSION) {
  const prompts = new FilePromptRegistry(store);
  const version = pinned // (1)
    ? await prompts.getVersion(pinned)
    : await prompts.latestVersion("support-triage");
  if (version === undefined) throw new Error(`No prompt version ${pinned ?? "for support-triage"}`);

  const spec = applyPromptVersionToAgentSpec(triage.spec, version); // (2)
  const result = await runAgent({ ...triage, spec }, "I was charged twice this month.");
  console.log(`v${version.version} ${version.id}: ${result.content}`); // (3)
  return { version, result };
}

if (process.argv[1] === import.meta.filename) {
  const step = process.argv[2]; // (4)
  if (step === "capture" || step === "publish") {
    const version = step === "capture" ? await captureCurrent() : await publishEdit();
    console.log(`v${version.version} ${version.id}`);
  } else {
    await main();
  }
}
