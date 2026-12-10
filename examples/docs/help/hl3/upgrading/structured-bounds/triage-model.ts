// A keyless stand-in for the upgrade pair in this directory: it answers each call with the next
// reply of its script, and keeps the text of every request it was sent.
import type { ModelProvider } from "@omega/core";

export function triageModel(replies: string[] = ['{"priority":5}', '{"priority":2}']) {
  const inputs: string[] = [];
  const provider: ModelProvider = {
    id: "triage-model",
    supports: ["text"],
    async generate(request) {
      const last = request.messages.filter((message) => message.role === "user").at(-1);
      inputs.push(typeof last?.content === "string" ? last.content : "");
      return { content: replies.shift() ?? '{"priority":1}' };
    }
  };
  return Object.assign(provider, { inputs });
}
