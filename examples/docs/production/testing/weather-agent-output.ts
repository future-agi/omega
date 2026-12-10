// The command behind the testing page's first output block: the scripted run of the weather agent
// from weather-agent.test.ts, printed step by step.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { messageToText } from "@omega/core";
import { lastToolOutputs, scriptedModel } from "@omega/core/testing";
import { main as run } from "./weather-agent.ts";

export async function main(): Promise<string[]> {
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      { toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] },
      (request) => `In Lisbon today it is ${lastToolOutputs(request)[0]!.output.forecast}.`
    ]
  });
  const result = await run({ providerFromModel: () => model });
  const [call] = result.toolResults;
  return [
    `call 1 offered: ${model.requests[0]!.tools.map((t) => t.name).join(", ")}`,
    `tool ${call!.name} -> ${JSON.stringify(call!.content)}`,
    `call 2 was shown: ${model.requests[1]!.messages.filter((m) => m.role === "tool").map(messageToText).join(" ")}`,
    `answer: ${String(result.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
