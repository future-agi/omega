// A tool wrapper returns the same tool with a different execute. The runtime only ever calls
// execute, so the wrapper decides what one call does: here, up to three attempts.
import { runAgent, tool, type JsonObject, type JsonValue, type ToolDefinition } from "@omega/core";

function withRetries<I extends JsonObject, O extends JsonValue>(
  definition: ToolDefinition<I, O>,
  attempts = 3
): ToolDefinition<I, O> {
  return {
    ...definition, // (1)
    execute: async (input, context) => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          return await definition.execute(input, context);
        } catch (error) {
          lastError = error; // (2)
        }
      }
      throw lastError; // (3)
    }
  };
}

export async function main(failures = 2) {
  let calls = 0;
  const checkStock = tool({
    name: "check_stock",
    description: "Check how many units of a product are in stock.",
    inputSchema: { sku: "string" },
    execute: ({ sku }: { sku: string }) => {
      calls += 1;
      if (calls <= failures) throw new Error("inventory service timed out");
      return { sku, units: 12 };
    }
  });
  const result = await runAgent(
    {
      name: "Shop assistant",
      instructions: "Check stock before you answer.",
      model: "openai:gpt-4o-mini",
      tools: [withRetries(checkStock)]
    },
    "Is SKU-19 in stock?"
  );
  const [call] = result.toolResults;
  console.log(`attempts: ${calls}, tool result: ${call?.ok ? "ok" : `failed (${call?.error})`}`);
  console.log(`answer: ${result.content}`);
  return { result, calls };
}

if (process.argv[1] === import.meta.filename) await main();
