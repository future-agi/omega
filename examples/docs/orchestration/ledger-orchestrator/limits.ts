// maxStalls and maxTurns: a stalled decision triggers a replan, the decision limit ends the run
// with MAX_TURNS, and an out-of-range option throws INVALID_OPTIONS from the factory.
import {
  agent,
  createLedgerOrchestrator,
  createOmega,
  createProviderFromModel,
  LedgerOrchestratorError
} from "@omega/core";

function team(maxTurns: number, maxStalls: number) {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: "coordinator", name: "Coordinator", model, memory: false,
        instructions: "Coordinate the team." }),
      agent({ id: "researcher", name: "Researcher", model, memory: false,
        instructions: "Find facts." })
    ]
  });
  return createLedgerOrchestrator({
    app,
    orchestrator: "coordinator",
    team: ["researcher"],
    maxTurns,
    maxStalls
  });
}

async function code(run: () => unknown): Promise<string> {
  try {
    await run();
    return "none";
  } catch (error) {
    return error instanceof LedgerOrchestratorError ? error.code : "unexpected";
  }
}

export async function main() {
  const replanned = await team(3, 1).run("Find the retry limit."); // (1)
  const limited = await code(() => team(1, 1).run("Find the retry limit.")); // (2)
  const invalid = await code(() => team(51, 1)); // (3)
  return {
    replans: replanned.replans,
    plan: replanned.ledger.task.plan,
    turns: replanned.turns.length,
    limited,
    invalid
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
