// On an app with a journal, a kickoff needs `executionId`. A restart of the same kickoff (same id)
// replays each task's recorded tool results instead of running the tools again; a new id runs them.
import {
  InMemoryOmegaDurableTaskJournalStore,
  agent,
  createOmega,
  createProviderFromModel,
  defineCrew,
  tool
} from "@future-agi/omega-core";

export async function main() {
  const store = new InMemoryOmegaDurableTaskJournalStore(); // (1)
  let refunds = 0;
  const refund = tool({
    name: "refund", description: "Refund the order.", inputSchema: { type: "object" },
    execute: () => `refund ${++refunds}`
  });
  const kickoff = (executionId?: string) => {
    const app = createOmega({ // a fresh app each time, as after a process restart
      journal: { store, runId: "billing" },
      providers: [createProviderFromModel("openai:gpt-6-luna")],
      agents: [agent({ id: "clerk", name: "Clerk", instructions: "Refund when asked.",
        model: "openai:gpt-6-luna", tools: [refund] })]
    });
    const crew = defineCrew({ app, tasks: [{ id: "refund", agent: "clerk",
      description: "Refund order {order}.", expectedOutput: "A confirmation." }] });
    return crew.kickoff({ order: "A-17" }, executionId === undefined ? {} : { executionId });
  };
  const missing = await kickoff().catch((error: Error) => error.message); // (2)
  const first = await kickoff("refund-A-17");
  const restart = await kickoff("refund-A-17"); // (3)
  const afterRestart = refunds;
  await kickoff("refund-A-17-again"); // (4)
  return { missing, first: first.output, restart: restart.output, afterRestart, refunds };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
