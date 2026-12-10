// A keyless stand-in: its first reply calls forecast, and its second answers from the tool's result.
import type { ModelProvider, ModelRequest } from "@omega/core";

export function cityModel(): ModelProvider {
  return {
    id: "city-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const toolReply = request.messages.filter((message) => message.role === "tool").at(-1);
      if (toolReply === undefined) return { content: "", toolCalls: [{ id: "c1", name: "forecast", arguments: { city: "Paris" } }] };
      return { content: String(toolReply.content) };
    }
  };
}
