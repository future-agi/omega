// How-to "Moderate inputs and outputs": a moderation client checks the user's messages, each model answer and each
// tool result, and a flagged text is replaced before the model or the user reads it.
import {
  moderationGuardrailCheck,
  moderationMiddleware,
  openAIModerationClient,
  runAgent,
  tool,
  type ModerationClient
} from "@omega/core";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by number.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

// Step 1: a moderation client. This one calls OpenAI's moderation endpoint with your key.
export function makeClient(env: Record<string, string | undefined>, fetchImpl?: typeof fetch): ModerationClient {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Set OPENAI_API_KEY (a key that may call the moderation endpoint).");
  return openAIModerationClient({ apiKey, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) }); // (1)
}

// Step 2: the middleware. Flagged text is replaced, and each flag is reported.
export async function main(env: Record<string, string | undefined> = process.env, fetchImpl?: typeof fetch, question = "Where is order 7?") {
  const flagged: string[] = [];
  const moderation = moderationMiddleware({
    client: makeClient(env, fetchImpl),
    onFlagged: (event) => flagged.push(`${event.stage}: ${event.categories.join(", ")}`) // (1)
  });
  const result = await runAgent(
    {
      name: "Support",
      instructions: "Answer questions about orders in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    question,
    { middleware: [moderation] } // (2)
  );
  for (const line of flagged) console.log(`flagged ${line}`);
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: use the same client as a guardrail check that refuses a flagged input.
export const refuseFlaggedInput = (client: ModerationClient) => moderationGuardrailCheck({ client });
