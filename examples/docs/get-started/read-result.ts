// Read what one run returns, and find its trace events: the result's traceId links the two.
import { InMemoryTraceSink, runAgent } from "@future-agi/omega-core";
import { getWeather } from "./hello.ts";

export async function main() {
  const trace = new InMemoryTraceSink(); // (1)
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-6-luna",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { trace }
  );
  console.log(`agent: ${result.agentId}`);
  console.log(`answer: ${result.content}`);
  for (const call of result.toolResults) {
    console.log(`tool result: ${call.name} ok=${call.ok} ${JSON.stringify(call.content)}`); // (2)
  }
  console.log(`messages: ${result.messages.map((message) => message.role).join(", ")}`);
  console.log(`usage: ${JSON.stringify(result.usage)}`);
  const events = await trace.list(result.traceId); // (3)
  const span = `${events[0]?.kind} to ${events.at(-1)?.kind}`;
  console.log(`trace: ${events.length} events for this run, ${span}`);
  return { result, events };
}

if (process.argv[1] === import.meta.filename) await main();
