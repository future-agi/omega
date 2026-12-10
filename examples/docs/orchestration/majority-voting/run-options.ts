// Run options: a vote forwards ordinary run options to every voter, needs explicit history with a
// sessionId, refuses resume state that belongs to one run, and throws when every voter fails.
import {
  OmegaMajorityVotingAllFailedError,
  createMajorityVoting,
  createOmega,
  createProviderFromModel,
  type OmegaAppRunOptions
} from "@omega/core";

export async function main() {
  const model = createProviderFromModel("openai:gpt-4o-mini");
  const voter = (id: string) => ({ id, name: id, instructions: `You are ${id}.`, model: model.id, tools: [] });
  const app = createOmega({ providers: [model], agents: [voter("ada"), voter("bo")] });
  const vote = createMajorityVoting({ app, voters: ["ada", "bo"] });
  const task = "Is the build green?";

  // (1) Forwarded to both voters; each gets its own copy of the history.
  const history = [{ role: "user" as const, content: "The build is on main." }];
  const result = await vote.run(task, { sessionId: "release-42", history, metadata: { ticket: "42" } });
  console.log(`voted: ${JSON.stringify(result.winner)} (${result.decidedBy})`);

  // (2) A sessionId without history: the vote cannot load the thread safely, so it refuses.
  const refusals: string[] = [];
  try {
    await vote.run(task, { sessionId: "release-42" });
  } catch (error) {
    refusals.push((error as Error).message);
  }

  // (3) Resume state of one run cannot be shared by independent voters.
  const resume = { pendingToolTurn: {} } as OmegaAppRunOptions;
  try {
    await vote.run(task, resume);
  } catch (error) {
    refusals.push((error as Error).message);
  }
  for (const message of refusals) console.log(`refused: ${message}`);

  // (4) Every voter fails: no winner, and the error keeps each voter's failure.
  try {
    await vote.run("Is the deploy green?");
  } catch (error) {
    if (!(error instanceof OmegaMajorityVotingAllFailedError)) throw error;
    console.log(`${error.code}: ${error.failures.map((failure) => failure.agentId).join(", ")}`);
  }
  return { result, refusals };
}

if (process.argv[1] === import.meta.filename) await main();
