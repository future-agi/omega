// FilePromptRegistry keeps every version in one JSON file. Registries that share the file, in one
// process or in several, see each other's versions.
import { readFile } from "node:fs/promises";
import { FilePromptRegistry } from "@omega/core";

export async function main(storePath = ".omega/prompts.json") {
  const writer = new FilePromptRegistry(storePath); // (1)
  const colleague = new FilePromptRegistry(storePath);

  const v1 = await writer.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket as billing, bug or other."
  });
  const v2 = await colleague.createVersion({
    promptId: "support-triage",
    name: "Support triage",
    template: "Classify the ticket. Reply with one word."
  }); // (2)

  const latest = await writer.latestVersion("support-triage"); // (3)
  const unknown = await writer.getVersion("promptv_0000000000000000"); // (4)
  const file = JSON.parse(await readFile(storePath, "utf8")) as {
    version: number;
    versions: unknown[];
  };
  return { v1, v2, latest, unknown, file };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
