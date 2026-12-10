// A stand-in model provider for the benchmark-agent option examples: it plays a fixed list of
// replies (repeating the last one) and keeps every request it received, so a test can check what
// the model was shown. It is not part of any shown code.
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";

export interface StandInModel extends ModelProvider {
  readonly requests: ModelRequest[];
}

export function standInModel(
  replies: readonly ModelResponse[],
  extra: Partial<Omit<ModelProvider, "generate">> = {}
): StandInModel {
  const requests: ModelRequest[] = [];
  return {
    id: "local-model",
    supports: ["text"],
    ...extra,
    requests,
    async generate(request) {
      requests.push(request);
      return replies[Math.min(requests.length - 1, replies.length - 1)]!;
    }
  };
}

/** A reply that asks for one file_write call. */
export const writeFileCall: ModelResponse = {
  content: "",
  toolCalls: [{ id: "call-1", name: "file_write", arguments: { path: "out.txt", content: "hi" } }],
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
};

/** A final answer. */
export const done: ModelResponse = {
  content: "Done.",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
};

/** A model that asks for one file_write in each conversation, then answers once the tool has run. */
export function writeThenAnswer(): StandInModel {
  const model = standInModel([done]);
  const generate = model.generate.bind(model);
  return {
    ...model,
    async generate(request) {
      const reply = await generate(request);
      return request.messages.some((message) => message.role === "tool") ? reply : writeFileCall;
    }
  };
}
