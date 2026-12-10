// A model that keeps searching. toolCallLimits caps one tool, or all tools under "*"; maxModelCalls
// caps the requests. Past any of them, the run ends with an OmegaRunLimitExceededError whose code says which.
import { OmegaRunLimitExceededError, runAgent, tool } from "@omega/core";

export async function main(limits: { maxModelCalls?: number; toolCallLimits?: Record<string, number> }) {
  let searches = 0;
  const searchFlights = tool({
    name: "search_flights",
    description: "Search flights for a route and a date.",
    inputSchema: { route: "string", date: "string" },
    execute: ({ route, date }: { route: string; date: string }) => {
      searches += 1;
      return { route, date, flights: 0 };
    }
  });
  try {
    await runAgent(
      {
        name: "Travel desk",
        instructions: "Search until you find a flight.",
        model: "openai:gpt-4o-mini",
        tools: [searchFlights]
      },
      "Any flight from LIS to PDL this week?",
      limits // (1)
    );
    console.log("answered");
    return { code: undefined, searches };
  } catch (error) {
    if (!(error instanceof OmegaRunLimitExceededError)) throw error;
    const tool = error.toolName !== undefined ? ` on ${error.toolName}` : "";
    console.log(`${error.code}: limit ${error.limit}${tool}, after ${searches} searches`); // (2)
    return { code: error.code, searches };
  }
}

if (process.argv[1] === import.meta.filename) await main({ toolCallLimits: { search_flights: 2 } });
