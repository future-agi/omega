// A text vote: three reviewers answer the same question, their answers are normalized and counted,
// and the most common answer wins.
import { createMajorityVoting, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = createProviderFromModel("openai:gpt-4o-mini");
  const reviewer = (id: string) => ({
    id,
    name: id,
    instructions: `You are ${id}. Answer approve or reject.`,
    model: model.id,
    tools: []
  });
  const app = createOmega({ providers: [model], agents: [reviewer("ada"), reviewer("bo"), reviewer("cy")] });
  const vote = createMajorityVoting({ app, voters: ["ada", "bo", "cy"] });
  const result = await vote.run("Should we merge pull request 42?");
  console.log(`winner: ${JSON.stringify(result.winner)} (${result.decidedBy})`);
  console.log(`counts: ${JSON.stringify(result.counts)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
