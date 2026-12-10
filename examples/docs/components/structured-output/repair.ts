// runJson's repair turn: a reply that breaks the schema goes back to the model with the errors, and
// the reply to that is checked again. After the last repair turn, runJson throws.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput, OmegaStructuredOutputError } from "@omega/core";

export async function main(ticket = "The export button does nothing.", maxRepairs = 1) {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Triage",
        instructions: "Classify the ticket.",
        model: "openai:gpt-4o-mini",
        output: jsonObjectOutput({
          category: { type: "string", enum: ["billing", "bug", "other"] }
        })
      })
    ]
  });

  try {
    const result = await app.runJson(ticket, { maxRepairs }); // (1)
    return { value: result.value, repairs: result.repairs }; // (2)
  } catch (error) {
    if (!(error instanceof OmegaStructuredOutputError)) throw error; // (3)
    return { kind: error.kind, errors: error.errors, repairs: error.repairs, lastReply: error.run.content }; // (4)
  }
}

if (process.argv[1] === import.meta.filename) await main();
