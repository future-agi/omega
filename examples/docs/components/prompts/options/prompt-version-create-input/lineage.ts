// PromptVersionCreateInput: `promptId`, `name`, `previousVersionId`, `label`, `authorId`, `tags`
// and `metadata`. Versions of one prompt share a promptId; each is numbered one after the latest.
import { InMemoryPromptRegistry } from "@omega/core";

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  const byName = await prompts.createVersion({
    name: "Support triage", // (1)
    template: "Classify it."
  });

  const v1 = await prompts.createVersion({
    promptId: "support-triage", // (2)
    name: "Support triage",
    template: "Classify the ticket as billing, bug or other.",
    label: "2026-09", // (3)
    authorId: "ana",
    tags: ["release"],
    metadata: { reviewTicket: "OPS-12" } // (4)
  });
  const v2 = await prompts.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket. Reply with one word."
  });
  const v3 = await prompts.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: v1.template,
    previousVersionId: v1.id // (5)
  });

  return { byName, v1, v2, v3 };
}

if (process.argv[1] === import.meta.filename) await main();
