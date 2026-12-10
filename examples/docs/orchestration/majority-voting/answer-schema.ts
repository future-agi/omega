// A structured vote: each voter returns JSON that must match answerSchema. Votes compare as
// canonical JSON, so object key order does not matter but array order does. An answer that fails
// the schema is a failure, not a vote.
import { createMajorityVoting, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = createProviderFromModel("openai:gpt-4o-mini");
  const reviewer = (id: string) => ({
    id,
    name: id,
    instructions: `You are ${id}. Return a verdict and the labels to add.`,
    model: model.id,
    tools: []
  });
  const app = createOmega({
    providers: [model],
    agents: [reviewer("ada"), reviewer("bo"), reviewer("cy"), reviewer("di")]
  });
  const vote = createMajorityVoting({
    app,
    voters: ["ada", "bo", "cy", "di"],
    answerSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["approve", "reject"] },
        labels: { type: "array", items: { type: "string" } }
      },
      required: ["verdict", "labels"],
      additionalProperties: false
    }
  });
  const result = await vote.run("Review pull request 42.");
  console.log(`winner: ${JSON.stringify(result.winner)} (${result.decidedBy})`);
  for (const vote of result.votes) console.log(`${vote.agentId}: ${vote.key}`);
  console.log(`failed: ${result.failures.map((failure) => failure.agentId).join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
