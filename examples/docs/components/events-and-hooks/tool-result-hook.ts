// onToolResult is the one run hook whose return value changes the run: return messages to add them
// after the turn's tool results, or { action: "finalize" } to make the next request the last one.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type RuntimeToolResultHandler
} from "@omega/core";

export async function main(hook: "note" | "finalize") {
  const searchFlights = tool({
    name: "search_flights",
    description: "Search flights between two airports.",
    inputSchema: { from: "string", to: "string" },
    execute: ({ from, to }: { from: string; to: string }) => ({ from, to, flights: 0 })
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(searchFlights)
  });

  const addNote: RuntimeToolResultHandler = (result) => {
    const flights = (result.content as { flights?: number } | null)?.flights;
    if (result.ok && flights === 0) {
      const note = "No flights found. Suggest a nearby airport instead.";
      return { role: "user", content: note }; // (1)
    }
  };
  const stopSearching: RuntimeToolResultHandler = () => ({
    action: "finalize", // (2)
    reason: "one search is enough"
  });

  return runtime.run(
    {
      id: "travel",
      name: "Travel desk",
      instructions: "Find flights for the user.",
      model: provider.id,
      tools: ["search_flights"]
    },
    { input: "Flights from LIS to PDL tomorrow?" },
    { onToolResult: hook === "note" ? addNote : stopSearching }
  );
}

if (process.argv[1] === import.meta.filename) await main("note");
