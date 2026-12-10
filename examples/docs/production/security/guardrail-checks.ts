// Guardrails with checks: an input check blocks a request matching a configured secret detector before the model
// is called, and an output check masks email addresses in the answer.
import { agent, piiCheck, runAgent, secretsCheck } from "@omega/core";

export async function main(request: string) {
  const support = agent({
    name: "Support",
    instructions: "Help with accounts.",
    model: "openai:gpt-4o-mini",
    guardrails: [
      {
        id: "no-credentials",
        description: "Never send credentials to the model.",
        severity: "block",
        check: secretsCheck(), // (1)
        stages: ["input"]
      },
      {
        id: "mask-emails",
        description: "Mask email addresses in answers.",
        severity: "warn",
        check: piiCheck({ action: "redact" }), // (2)
        stages: ["output"]
      }
    ]
  });
  const result = await runAgent(support, request);
  const outcome = result.guardrails?.[0]; // (3)
  console.log(`${outcome ? `${outcome.guardrailId} ${outcome.action}` : "passed"}: ${String(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main("How do I get a refund?");
