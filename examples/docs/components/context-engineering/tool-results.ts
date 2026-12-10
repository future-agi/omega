// Tool results: the model receives each result as JSON text. projectResultForModel sends a smaller
// shape to the model, while the run keeps the full result.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

const findFlights = tool({
  name: "find_flights",
  description: "Flights between two airports.",
  inputSchema: { from: "string", to: "string" },
  execute: () => ({
    flights: [
      { number: "TP123", departs: "07:40", fareClasses: ["Y", "B", "M", "H"], aircraft: "A321neo" },
      { number: "TP125", departs: "12:15", fareClasses: ["Y", "M"], aircraft: "A320" }
    ]
  }),
  projectResultForModel: (output) => { // (1)
    const flights = (output as { flights: { number: string; departs: string }[] }).flights;
    return flights.map((flight) => `${flight.number} ${flight.departs}`);
  }
});

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Flights",
        instructions: "Find a flight, then answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: [findFlights]
      })
    ]
  });
  return app.run("Which flights go from Oporto to Lisbon?");
}

if (process.argv[1] === import.meta.filename) console.log(await main());
