// A custom normalize: count answers by their first word, so "Approve." and "approve, with nits"
// are the same vote. The winner is still the first original answer, not the key.
import { createMajorityVoting, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = createProviderFromModel("openai:gpt-4o-mini");
  const reviewer = (id: string) => ({
    id,
    name: id,
    instructions: `You are ${id}. Start your answer with approve or reject.`,
    model: model.id,
    tools: []
  });
  const app = createOmega({ providers: [model], agents: [reviewer("ada"), reviewer("bo"), reviewer("cy")] });
  const vote = createMajorityVoting({
    app,
    voters: ["ada", "bo", "cy"],
    normalize: (answer) => answer.trim().toLowerCase().split(/\W+/)[0] ?? ""
  });
  const result = await vote.run("Should we merge pull request 42?");
  console.log(`winner: ${JSON.stringify(result.winner)} (${result.decidedBy})`);
  console.log(`counts: ${JSON.stringify(result.counts)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
