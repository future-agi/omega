// diffPromptVersions, summarizePromptVersion and promptVersionToJson: compare two versions, and
// serialize one for a log line or for your own store.
import {
  diffPromptVersions,
  InMemoryPromptRegistry,
  promptVersionToJson,
  summarizePromptVersion
} from "@omega/core";

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  const triage = { promptId: "support-triage", name: "Support triage", tags: ["release"] };
  const v1 = await prompts.createVersion({
    ...triage,
    template: "Classify the ticket.",
    label: "2026-08"
  });
  const v2 = await prompts.createVersion({
    ...triage,
    template: "Classify the ticket. Reply with one word.",
    label: "2026-09"
  });

  const diff = diffPromptVersions(v1, v2); // (1)
  const summary = summarizePromptVersion(v2); // (2)
  const stored = promptVersionToJson(v2); // (3)
  return { v1, v2, diff, summary, stored };
}

if (process.argv[1] === import.meta.filename) await main();
