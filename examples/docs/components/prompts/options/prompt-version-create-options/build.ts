// PromptVersionCreateOptions: createPromptVersion builds a version record without storing it, for a
// registry of your own. `version` and `createdAt` override the number and the timestamp.
import { createPromptVersion } from "@omega/core";

export function main() {
  const input = {
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket. Reply with one word."
  };
  const first = createPromptVersion(input); // (1)
  const imported = createPromptVersion(input, first, {
    version: 7, // (2)
    createdAt: "2026-09-01T00:00:00.000Z" // (3)
  });
  return { first, imported };
}

if (process.argv[1] === import.meta.filename) main();
