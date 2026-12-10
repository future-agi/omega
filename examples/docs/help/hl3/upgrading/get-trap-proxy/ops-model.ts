// A keyless stand-in for the upgrade pair in this directory. On its first turn it calls
// clear_cache once; once the tool has answered, it replies with the tool's result, or with the
// refusal the tool call came back with.
import type { ModelProvider, ModelRequest } from "@omega/core";

export function opsModel(): ModelProvider {
  return {
    id: "ops-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const toolReply = request.messages.find((message) => message.role === "tool");
      if (toolReply === undefined) {
        return { content: "", toolCalls: [{ id: "c1", name: "clear_cache", arguments: {} }] };
      }
      return { content: String(toolReply.content) };
    }
  };
}
