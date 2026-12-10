// DefineAgentOptions: `id`, `name`, `version`, `description` and `metadata`. agent() copies them to
// the spec. The model is sent the instructions, never these labels.
import { agent, runAgent } from "@omega/core";

export async function main() {
  const derived = agent({ name: "Order support!", instructions: "Answer order questions." }); // (1)

  const labelled = agent({
    id: "support-v2", // (2)
    name: "Order support",
    version: "2026-09",
    description: "Answers order-status questions for the web shop.",
    metadata: { team: "commerce", ticketQueue: "orders" }, // (3)
    instructions: "Answer order questions in one sentence.",
    model: "openai:gpt-4o-mini"
  });
  const result = await runAgent(labelled, "Where is order A-1042?");

  return { derivedId: derived.spec.id, spec: labelled.spec, result };
}

if (process.argv[1] === import.meta.filename) await main();
