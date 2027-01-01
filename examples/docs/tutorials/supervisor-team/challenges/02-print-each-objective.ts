// Challenge 2 of "Build a supervisor with specialist agents": print the objective each member is
// given. A member sees its objective, not the whole goal, so this is what the planner told it.
import {
  createOmega,
  createProviderFromModel,
  type ModelProvider,
  type SocietyTreeStreamEvent
} from "@future-agi/omega-core";
import { approveDelegation, delegateTool, GOAL, leadAgent } from "../02-delegate-to-a-society.ts";

export function objectiveLog() {
  return (event: SocietyTreeStreamEvent) => {
    if (event.kind !== "agent.task.delegated") return;
    const { subtaskId, objective } = event.metadata ?? {}; // (1)
    console.log(`${String(subtaskId)}: ${String(objective)}`);
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const delegate = delegateTool(provider, objectiveLog());
  const app = createOmega({
    providers: [provider], agents: [leadAgent(provider.id, delegate)], approveTool: approveDelegation
  });
  return app.run("lead", GOAL);
}
