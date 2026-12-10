// ToolAnnotations.resultMedia: a tool whose result is useless without its media is offered only to a
// provider that can carry that media back to the model.
import { runAgent, tool } from "@omega/core";

// A 1x1 PNG stands in for a rendered chart.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export const viewChart = tool({
  name: "view_chart",
  description: "Render this week's sales chart as an image.",
  inputSchema: {},
  annotations: { readOnly: true, resultMedia: ["image"] }, // (1)
  execute: (_input, context) => {
    context.emitMedia?.([{ type: "image", mimeType: "image/png", data: PNG }]); // (2)
    return { rendered: true };
  }
});

export const playClip = tool({
  name: "play_clip",
  description: "Play the last support call as audio.",
  inputSchema: {},
  annotations: { readOnly: true, resultMedia: ["audio"] }, // (3)
  execute: () => ({ played: true })
});

export async function main() {
  return runAgent(
    {
      name: "Analyst",
      instructions: "Use the tools you have.",
      model: "openai:gpt-4o-mini",
      tools: [viewChart, playClip]
    },
    "Summarise this week."
  );
}

if (process.argv[1] === import.meta.filename) await main();
