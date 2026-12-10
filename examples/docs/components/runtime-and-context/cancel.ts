// Cancel a run with an AbortSignal. The runtime passes the run's signal to each tool as
// context.signal; a tool that spends real time should stop when it fires.
import { runAgent, tool } from "@omega/core";

export async function main() {
  const cancel = new AbortController();
  const events: string[] = [];
  const slowSearch = tool({
    name: "slow_search",
    description: "Search a slow index.",
    inputSchema: { query: "string" },
    execute: async ({ query }: { query: string }, context) => {
      events.push("search started");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        context.signal?.addEventListener("abort", () => { // (1)
          clearTimeout(timer);
          events.push("search stopped");
          resolve();
        });
      });
      return { query, hits: [] };
    }
  });
  setTimeout(() => cancel.abort(), 100); // (2)
  try {
    await runAgent(
      {
        name: "Researcher",
        instructions: "Search, then answer.",
        model: "openai:gpt-4o-mini",
        tools: [slowSearch]
      },
      "Find papers on sandboxing.",
      { run: { signal: cancel.signal } } // (3)
    );
  } catch (error) {
    events.push(`run rejected: ${(error as Error).name}`);
  }
  for (const event of events) console.log(event);
  return events;
}

if (process.argv[1] === import.meta.filename) await main();
