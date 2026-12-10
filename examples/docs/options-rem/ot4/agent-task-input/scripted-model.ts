// A stand-in model for the AgentTaskInput example; it is not part of any shown code. It writes
// out.txt with file_write, then answers once the tool has run. For a goal that says "keep
// reading", it calls file_read on every turn and never answers. It keeps every request.
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";

export interface ScriptedModel extends ModelProvider {
  readonly requests: ModelRequest[];
}

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

export function scriptedModel(): ScriptedModel {
  const requests: ModelRequest[] = [];
  return {
    id: "local-model",
    supports: ["text"],
    requests,
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      const goal = JSON.stringify(request.messages.find((message) => message.role === "user")?.content);
      const toolRan = request.messages.some((message) => message.role === "tool");
      if (goal.includes("keep reading")) {
        const call = { id: `read-${requests.length}`, name: "file_read", arguments: { path: "README.md" } };
        return { content: "", toolCalls: [call], usage };
      }
      if (goal.includes("Write hi") && !toolRan) {
        const call = { id: "write-1", name: "file_write", arguments: { path: "out.txt", content: "hi" } };
        return { content: "", toolCalls: [call], usage };
      }
      return { content: "Done.", usage };
    }
  };
}
