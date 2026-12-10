// A scripted lead model for the tool examples: its first reply asks for the given tool calls, and
// its second reply is a fixed answer. No key and no network.
import type { JsonObject, ModelProvider } from "@omega/core";

type Call = { name: string; arguments: JsonObject };

export function scriptedLead(calls: Call[], answer = "Done."): ModelProvider {
  let turn = 0;
  return {
    id: "scripted-lead",
    supports: ["text"],
    billing: "free",
    generate: async () => (turn++ === 0
      ? { content: "", toolCalls: calls.map((call, n) => ({ id: `call_${n + 1}`, ...call })) }
      : { content: answer })
  };
}
