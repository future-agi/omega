// The check behind "Agents asking agents": the example on a function model, no API key. The planner asks the travel
// desk on its first turn and books from the answer on its second; the travel desk answers from what its memory gave it.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/ask-agent/agents-asking-agents-check.ts
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { main as example } from "./agents-asking-agents.ts";

const text = (request: ModelRequest): string =>
  request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");

export function responder() {
  return functionModel({
    id: "openai:gpt-4o-mini",
    respond: (request) => {
      const tool = request.messages.filter((message) => message.role === "tool").at(-1);
      if (request.agent.id === "trip-planner") {
        if (tool === undefined) {
          return { toolCalls: [{ id: "ask-1", name: "ask_agent", arguments: { agent: "travel-desk", request: "Which seat and train does Rowan Vale prefer?" } }] };
        }
        const answer = (JSON.parse(String(tool.content)) as { answer?: string }).answer;
        return `Booked: ${answer}`;
      }
      return text(request).includes("7:40 train") ? "An aisle seat on the 7:40 train to Lisbon." : "I have no notes on Rowan Vale.";
    }
  });
}

export async function main() {
  const model = responder();
  const outcome = await example(model);
  return { ...outcome, model };
}

if (process.argv[1] === import.meta.filename) await main();
