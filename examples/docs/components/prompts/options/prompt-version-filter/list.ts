// PromptVersionFilter: `promptId`, `tag`, `tags` and `limit`. listVersions sorts by prompt id, then
// version number, and a string is shorthand for `{ promptId }`.
import { InMemoryPromptRegistry, type PromptVersion } from "@omega/core";

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  const triage = { promptId: "support-triage", name: "Support triage" };
  await prompts.createVersion({ ...triage, template: "Version one.", tags: ["release"] });
  await prompts.createVersion({ ...triage, template: "Version two.", tags: ["draft"] });
  await prompts.createVersion({ ...triage, template: "Version three.", tags: ["release"] });
  await prompts.createVersion({
    promptId: "ticket-message",
    name: "Ticket message",
    template: "{{ticket}}",
    tags: ["release", "user-facing"]
  });

  const label = (version: PromptVersion) => `${version.promptId} v${version.version}`;
  return {
    all: (await prompts.listVersions()).map(label),
    oneprompt: (await prompts.listVersions("support-triage")).map(label), // (1)
    tagged: (await prompts.listVersions({ tag: "release" })).map(label), // (2)
    allTags: (await prompts.listVersions({ tags: ["release", "user-facing"] })).map(label),
    lastTwo: (await prompts.listVersions({ promptId: "support-triage", limit: 2 })) // (3)
      .map(label),
    limitZero: (await prompts.listVersions({ limit: 0 })).map(label) // (4)
  };
}

if (process.argv[1] === import.meta.filename) await main();
