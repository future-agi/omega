// DefineAgentOptions: `guardrails`. An item with a `check` is enforced: this input check reads the
// request before the model is called. The spec keeps only the id, description and severity.
import { agent, piiCheck, runAgent } from "@omega/core";

export async function main(request: string) {
  const support = agent({
    name: "Support",
    instructions: "Help with orders.",
    model: "openai:gpt-4o-mini",
    guardrails: [
      {
        id: "no-card-numbers",
        description: "Never send card numbers to the model.",
        severity: "block", // (1)
        check: piiCheck(), // (2)
        stages: ["input"] // (3)
      }
    ]
  });
  const result = await runAgent(support, request);
  return { guardrails: support.spec.guardrails, result };
}

if (process.argv[1] === import.meta.filename) await main("Where is order A-1042?");
