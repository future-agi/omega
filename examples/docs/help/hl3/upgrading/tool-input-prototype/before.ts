import { agent, createOmega, tool, type ModelProvider } from "@omega/core";
import { cityModel } from "./city-model.ts";

export async function main(model: ModelProvider = cityModel()) {
  const forecast = tool({
    name: "forecast",
    description: "Forecast for a city.",
    inputSchema: { type: "object", properties: { city: { type: "string" } } },
    // input.hasOwnProperty is undefined on a validated input, so this call throws a TypeError.
    execute: (input: { city?: string }) => ({ hasCity: input.hasOwnProperty("city") })
  });
  const weather = agent({ id: "weather", name: "Weather", instructions: "Forecast the city.", model: model.id, tools: ["forecast"] });
  const app = createOmega({ providers: [model], tools: [forecast], agents: [weather] });
  const result = await app.run("weather", "Forecast for Paris.");
  return result.toolResults;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
