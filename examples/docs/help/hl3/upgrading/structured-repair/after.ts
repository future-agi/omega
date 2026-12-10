import { agent, createOmega, jsonObjectOutput, OmegaStructuredOutputError, type ModelProvider } from "@omega/core";
import { triageModel } from "../structured-bounds/triage-model.ts";

export async function main(model: ModelProvider = triageModel()) {
  const triage = agent({
    name: "Triage",
    instructions: "Rate the ticket's priority from 1 to 3.",
    model: model.id,
    output: jsonObjectOutput({ priority: { type: "integer", minimum: 1, maximum: 3 } })
  });
  const app = createOmega({ providers: [model], agents: [triage] });

  try {
    return { value: (await app.runJson("The export button does nothing.")).value };
  } catch (error) {
    if (error instanceof OmegaStructuredOutputError) return { failed: error.message };
    throw error;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
