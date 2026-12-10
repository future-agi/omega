// ContextRotDetectorOptions: which checks the detector runs, and what a signal does to the run.
// The same empty search result meets four detectors: one stops the run, three let it go on.
import { createContextRotDetector, runAgent, tool } from "@omega/core";

const searchOrders = tool({
  name: "search_orders",
  description: "Find orders for a customer email.",
  inputSchema: { email: "string" },
  execute: () => [] // (1)
});
const support = {
  name: "Support",
  instructions: "Find the order, then answer.",
  model: "openai:gpt-4o-mini",
  tools: [searchOrders]
};

export const detectors = {
  attended: createContextRotDetector({ interactive: true }), // (2)
  logOnly: createContextRotDetector({
    dispositions: { empty_result_consumed: "continue_logged" } // (3)
  }),
  shapeOnly: createContextRotDetector({ kinds: ["shape_mismatch"] }), // (4)
  emptyIsFine: createContextRotDetector({ flagEmptyResults: false }) // (5)
};

export async function main(detector: keyof typeof detectors) {
  const question = "Where is my order? I am ana@example.com.";
  return runAgent(support, question, { rotDetector: detectors[detector] });
}

if (process.argv[1] === import.meta.filename) await main("attended");
