// How-to "Answer a hard question with a heavy swarm": a planner splits one question into a
// sub-question per specialist role, the roles answer at the same time, a synthesizer writes the
// answer, and the verification role reviews it until it has no objections or the rounds run out.
// Step 1 is the swarm, step 2 the run, step 3 the per-role results and rounds, step 4 the check.
import { createHeavySwarm, createOmega, createProviderFromModel } from "@omega/core";

export async function main(question = "Should we move our nightly batch jobs to spot instances?") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const swarm = createHeavySwarm({ app, model: "openai:gpt-4o-mini", maxRounds: 3 }); // (1)

  const result = await swarm.run(question, { sessionId: "batch-review" }); // (1)

  for (const role of result.roles) {
    console.log(`${role.role}: ${"output" in role ? role.output : "failed"}`); // (1)
  }
  for (const round of result.rounds) console.log(`round ${round.round}: ${round.answer}`);

  const verified = result.stopReason === "no_objections"; // (1)
  console.log(`stopReason: ${result.stopReason}`);
  console.log(`verified: ${verified}`);
  return { result, verified };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
