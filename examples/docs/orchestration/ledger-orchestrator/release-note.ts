// A ledger orchestrator: a coordinator writes the task ledger, picks a member per decision, and
// writes the final answer once a progress ledger reports the request satisfied.
import { agent, createLedgerOrchestrator, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: "coordinator", name: "Coordinator", model, memory: false,
        instructions: "Coordinate the team." }),
      agent({ id: "researcher", name: "Researcher", model, memory: false,
        instructions: "Find facts." }),
      agent({ id: "writer", name: "Writer", model, memory: false,
        instructions: "Write release notes." })
    ]
  });
  const orchestrator = createLedgerOrchestrator({
    app, // (1)
    orchestrator: "coordinator", // (2)
    team: ["researcher", "writer"],
    maxTurns: 5, // (3)
    maxStalls: 2
  });
  const result = await orchestrator.run("Write a release note for upload retries.");
  return {
    answer: result.answer,
    task: result.ledger.task,
    satisfied: result.ledger.progress.requestSatisfied,
    turns: result.turns.map((turn) => `${turn.speaker} (${turn.status}): ${turn.output}`),
    replans: result.replans
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
