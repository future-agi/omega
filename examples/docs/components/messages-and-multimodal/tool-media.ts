// A tool that returns an image for the model to look at. `context.emitMedia` hands the image to the
// runtime, which sends it back with the tool result on providers that can carry it.
import { runAgent, tool } from "@omega/core";

export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

export const viewChart = tool({
  name: "view_chart",
  description: "Show today's sales chart.",
  annotations: { resultMedia: ["image"] }, // (1)
  execute: (_input, context) => {
    const chart = { type: "image" as const, mimeType: "image/png", data: PNG };
    const delivery = context.emitMedia?.([chart]); // (2)
    return { shown: delivery?.accepted === true }; // (3)
  }
});

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Analyst", instructions: "Look at the chart, then answer.", model, tools: [viewChart] },
    "Did sales go up today?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
