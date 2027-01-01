// Challenge 1 of "Build a supervisor with specialist agents": make every delegation wait for a
// person. delegate_to_society is risk "high", so the default threshold asks this handler.
import {
  createOmega,
  createProviderFromModel,
  type ModelProvider,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { delegateTool, GOAL, leadAgent } from "../02-delegate-to-a-society.ts";

/** Your person's answer: a chat button, a ticket, a queue. The run waits for it. */
export type AskPerson = (task: string) => Promise<boolean>;

export function approveDelegations(askPerson: AskPerson): ToolApprovalHandler {
  return async (request) => {
    const { task } = request.arguments as { task: string };
    const approved = await askPerson(task); // (1)
    const reason = approved ? "Approved by the buyer." : "The buyer did not approve this split.";
    return { approved, reason, reviewerId: "buyer" };
  };
}

export async function main(
  askPerson: AskPerson,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const app = createOmega({
    providers: [provider],
    agents: [leadAgent(provider.id, delegateTool(provider))],
    approveTool: approveDelegations(askPerson)
  });
  return app.run("lead", GOAL);
}
