import { assertNoNetworkAttempts } from "./model-env.mjs";
import { createMockModel } from "@mastra/core/test-utils/llm-mock";

// Only the native v2 MODEL is simulated. There is no conversation cache, provider
// server, fake Agent, stream wrapper, tool, or inference during module evaluation.
let calls = 0;
export const model = createMockModel({ version: "v2", mockText: "Unused fixture default." });
model.doStream = async (options) => {
  calls += 1;
  if (calls > 3 || !Array.isArray(options.prompt)) throw new Error("Unexpected model invocation.");
  assertNoNetworkAttempts();
  const markers = options.prompt.filter((message) => message.role === "user").map((message) => {
    const content = typeof message.content === "string" ? message.content
      : Array.isArray(message.content) ? message.content.filter((part) => part.type === "text")
        .map((part) => part.text).join("") : "";
    const input = JSON.parse(content);
    if (input === null || typeof input !== "object" || Array.isArray(input)
      || typeof input.marker !== "string" || input.marker.length === 0 || input.marker.length > 160) {
      throw new Error("Native user prompt lacks a fixture marker.");
    }
    return input.marker;
  });
  if (markers.length === 0 || markers.length > 2) throw new Error("Unexpected native prompt history.");
  const text = JSON.stringify({ markers, modelCall: calls, networkAttempts: assertNoNetworkAttempts() });
  const chunks = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "fixture-text" },
    { type: "text-delta", id: "fixture-text", delta: text.slice(0, 5) },
    { type: "text-delta", id: "fixture-text", delta: text.slice(5) },
    { type: "text-end", id: "fixture-text" },
    { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }
  ];
  let index = 0;
  return { warnings: [], stream: new ReadableStream({
    pull(controller) {
      assertNoNetworkAttempts();
      if (index === chunks.length) { controller.close(); return; }
      controller.enqueue(chunks[index++]);
    }
  }) };
};
model.doGenerate = async () => { throw new Error("Unexpected non-streaming model invocation."); };
