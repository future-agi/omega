import { agent, createOmega, jsonObjectOutput, type ModelProvider } from "@omega/core";
import { triageModel } from "./triage-model.ts";

export async function main(model: ModelProvider = triageModel()) {
  const triage = agent({
    name: "Triage",
    instructions: "Rate the ticket's priority from 1 to 3.",
    model: model.id,
    output: jsonObjectOutput({ priority: { type: "integer", minimum: 1, maximum: 3 } })
  });
  const app = createOmega({ providers: [model], agents: [triage] });

  const ticket = "The export button does nothing.";
  try {
    return (await app.runJson(ticket)).value;
  } catch (error) {
    const retry = `${ticket}\nYour last reply was rejected: ${(error as Error).message}`;
    return (await app.runJson(retry)).value;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
