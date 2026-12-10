// Pass a retrieval hit to Claude as a search_result part: in the user's message, and in a tool's result.
// Citations are on by default on Anthropic's API; `citations: false` on the provider turns them off.
import { runAgent, tool } from "@omega/core";

const hit = {
  type: "search_result" as const,
  source: "https://example.com/refunds",
  title: "Refund policy",
  content: [{ type: "text" as const, text: "Refunds are paid within 14 days." }]
};

export const lookup = tool({
  name: "lookup",
  description: "Search the help center.",
  annotations: { readOnly: true, resultMedia: ["search_result"] }, // (1)
  execute: (_input, context) => {
    context.emitMedia?.([hit]); // (2)
    return { found: 1 };
  }
});

export async function main(model = "anthropic:claude-sonnet-4-6") {
  const result = await runAgent(
    { name: "Support", instructions: "Answer from the search results.", model, tools: [lookup] },
    [
      { type: "text", text: "How long do refunds take?" },
      hit // (3)
    ]
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
