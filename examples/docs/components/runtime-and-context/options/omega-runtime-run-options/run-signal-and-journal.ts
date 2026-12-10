// OmegaRuntimeRunOptions: `signal` and `journal` for one runtime.run call. The input's own signal
// wins over the option; a per-call journal replays a tool call that already finished.
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool
} from "@omega/core";

export async function main() {
  let charges = 0;
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card.",
    inputSchema: { amountUsd: "number" },
    execute: ({ amountUsd }: { amountUsd: number }) => {
      charges += 1;
      return { charged: amountUsd };
    }
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(chargeCard),
    trace
  });
  const agent = {
    id: "checkout",
    name: "Checkout",
    instructions: "Charge the card, then confirm.",
    model: provider.id,
    tools: ["charge_card"]
  };

  const stale = AbortSignal.abort(); // (1)
  const optionOnly = await runtime.run(agent, { input: "Charge 20 dollars." }, { signal: stale })
    .catch((error: Error) => error.name);
  const inputWins = await runtime.run(
    agent,
    { input: "Charge 20 dollars.", signal: new AbortController().signal }, // (2)
    { signal: stale }
  );

  charges = 0;
  const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "order-A-1042" };
  const firstTry = await runtime.run(agent, { input: "Charge 20 dollars." }, { journal }) // (3)
    .then(() => "answered", () => "rejected");
  const retry = await runtime.run(agent, { input: "Charge 20 dollars." }, { journal });
  const replayed = trace.events.filter((event) => event.kind === "tool.replayed").length;

  console.log(`option signal only: ${optionOnly}`);
  console.log(`input signal wins:  ${inputWins.content}`);
  console.log(`journal, first try: ${firstTry}`);
  console.log(`journal, retry:     ${retry.content}`);
  console.log(`replayed ${replayed}, charged ${charges} time`);
  return { optionOnly, inputWins, firstTry, retry, charges, replayed };
}

if (process.argv[1] === import.meta.filename) await main();
