// How a vote is decided: a unique leader without a majority (plurality), a tie with no
// tieBreaker (none), and the same tie settled by a judge agent (tieBreaker).
import { createMajorityVoting, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = createProviderFromModel("openai:gpt-4o-mini");
  const voter = (id: string) => ({
    id,
    name: id,
    instructions: `You are ${id}. Answer with one colour.`,
    model: model.id,
    tools: []
  });
  const judge = {
    id: "judge",
    name: "judge",
    instructions: "You are judge. Pick the candidate that best answers the task.",
    model: model.id,
    tools: []
  };
  const app = createOmega({
    providers: [model],
    agents: [voter("ada"), voter("bo"), voter("cy"), voter("di"), judge]
  });
  const task = "Pick a colour for the release banner.";

  const four = createMajorityVoting({ app, voters: ["ada", "bo", "cy", "di"] });
  const plurality = await four.run(task); // (1)

  const two = createMajorityVoting({ app, voters: ["ada", "bo"] });
  const none = await two.run(task); // (2)

  const judged = createMajorityVoting({ app, voters: ["ada", "bo"], tieBreaker: "judge" });
  const tieBreaker = await judged.run(task); // (3)

  for (const result of [plurality, none, tieBreaker]) {
    console.log(`${result.decidedBy}: ${JSON.stringify(result.winner)} ${JSON.stringify(result.counts)}`);
  }
  return { plurality, none, tieBreaker };
}

if (process.argv[1] === import.meta.filename) await main();
