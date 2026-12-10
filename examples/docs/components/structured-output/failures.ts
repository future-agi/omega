// What runJson does with each kind of reply: a bad one gets one repair turn, then throws.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export async function main(calls: number) {
  const output = jsonObjectOutput(
    { category: { type: "string", enum: ["billing", "bug", "other"] } },
    {
      parse: (json) => {
        const { category } = json as { category: string };
        if (category === "other") throw new Error("Route 'other' tickets by hand."); // (1)
        return json;
      }
    }
  );
  const triage = agent({
    name: "Triage",
    instructions: "Classify the ticket.",
    model: "openai:gpt-4o-mini",
    output
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [triage]
  });

  const outcomes: string[] = [];
  for (let call = 0; call < calls; call += 1) {
    try {
      const result = await app.runJson("The export button does nothing.");
      outcomes.push(`value ${JSON.stringify(result.value)}`);
    } catch (error) {
      outcomes.push(`throws ${(error as Error).message}`); // (2)
    }
  }
  return outcomes;
}

if (process.argv[1] === import.meta.filename) await main(1);
