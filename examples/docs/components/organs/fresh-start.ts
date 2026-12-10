// The context manager notices an agent repeating one call and restarts the attempt from a brief:
// the raw turns of the stuck attempt are dropped, and the model reads the goal, what it learned and
// a request to try another way. When the fresh starts run out, it stops the run instead.
import {
  InMemoryTraceSink,
  RuntimeContextManager,
  runAgent,
  tool,
  type RunOutput
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const searchDocs = tool({
    name: "search_docs",
    description: "Search the help centre.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true },
    execute: ({ query }: { query: string }) =>
      query.includes("returns") ? { hits: ["Refunds: 30 days from delivery."] } : { hits: [] }
  });
  const trace = new InMemoryTraceSink();
  const result: RunOutput = await runAgent(
    { name: "Support", instructions: "Answer from the docs.", model, tools: [searchDocs] },
    "How long is the refund window?",
    {
      trace,
      contextManager: new RuntimeContextManager({
        windowMax: 100_000, // (1)
        thresholds: {
          compactAtTokenFraction: 0.8,
          consolidateAtEpisodicPressure: 1_000_000,
          stuckRepeatCount: 3, // (2)
          stallTurns: 6,
          maxFreshStarts: 1 // (3)
        }
      })
    }
  );
  return { result, trace };
}

if (process.argv[1] === import.meta.filename) await main();
