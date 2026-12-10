// Images on a Chat Completions endpoint: the `detail` level an image asks for, and images that a
// tool returns. Chat Completions has no place for an image in a tool result, so the bridge sends it
// in a user message right after the tool results.
import { chatCompletionsModel, runAgent, tool } from "@omega/core";

export const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

const screenshot = tool({
  name: "take_screenshot",
  description: "A screenshot of the status dashboard.",
  execute: (_input, context) => {
    const sent = context.emitMedia?.([{ type: "image", mimeType: "image/png", data: PIXEL }]);
    return { captured: sent?.accepted === true };
  }
});

export async function main() {
  const vision = chatCompletionsModel({
    id: "vision",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-vl-7b-instruct",
    toolResultImageBridge: "user-message", // (1)
    imageDetailPolicy: "standard" // (2)
  });
  return runAgent(
    {
      name: "Checker",
      instructions: "Take a screenshot, then say whether the dashboard is green.",
      model: vision.id,
      tools: [screenshot]
    },
    [
      { type: "text", text: "Here is yesterday's dashboard. Is today's the same?" },
      { type: "image", mimeType: "image/png", data: PIXEL, imageDetail: "high" }
    ],
    { providers: [vision] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
