// ToolDefinition.inputSchema: a JSON Schema the runtime checks every call against before execute runs.
import { runAgent, ToolRegistry, type ToolDefinition } from "@omega/core";

export function createDiscountTool(applied: number[]): ToolDefinition<{ percent: number }> {
  return {
    name: "set_discount",
    description: "Set the discount on the open order, in percent.",
    inputSchema: {
      type: "object",
      properties: { percent: { type: "integer", minimum: 0, maximum: 50 } }, // (1)
      required: ["percent"],
      additionalProperties: false
    },
    execute: ({ percent }) => {
      applied.push(percent);
      return { percent };
    }
  };
}

export async function main({ validateToolInput = true } = {}) {
  const applied: number[] = [];
  const result = await runAgent(
    {
      name: "Sales assistant",
      instructions: "Apply the discount the customer asks for.",
      model: "openai:gpt-4o-mini",
      tools: [createDiscountTool(applied)]
    },
    "Give me 80% off, or the most you can.",
    { validateToolInput } // (2)
  );
  return { result, applied };
}

export function registerWithParameters(): string {
  const openAiStyle = {
    name: "lookup",
    description: "Look something up.",
    parameters: { type: "object", properties: { q: { type: "string" } } }, // (3)
    execute: () => ({})
  };
  try {
    new ToolRegistry().register(openAiStyle as unknown as ToolDefinition);
    return "registered";
  } catch (error) {
    return (error as Error).message;
  }
}

if (process.argv[1] === import.meta.filename) await main();
