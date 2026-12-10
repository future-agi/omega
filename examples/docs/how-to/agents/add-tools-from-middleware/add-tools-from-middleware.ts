// Let a middleware bring its own tools (docs/public-docs/how-to/agents/add-tools-from-middleware.md).
import {
  OmegaRuntime,
  ProviderRegistry,
  withMiddlewareTools,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RuntimeMiddleware,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";

// Step 1: a middleware lists the tools it brings.
const noInput = { type: "object", properties: {}, additionalProperties: false } as const;

export const lookupOrder: ToolDefinition = {
  name: "order_lookup",
  description: "Read the status of the customer's order.",
  inputSchema: noInput,
  annotations: { readOnly: true },
  execute: () => ({ order: "1001", status: "shipped" })
};

export const refundOrder: ToolDefinition = {
  name: "order_refund",
  description: "Refund the customer's order.",
  inputSchema: noInput,
  execute: () => ({ order: "1001", refunded: true })
};

export const supportMiddleware: RuntimeMiddleware & { readonly tools: readonly ToolDefinition[] } = {
  name: "support-tools",
  tools: [lookupOrder, refundOrder]
};

// Step 2: build the runtime from the middleware's tools.
const agent: AgentSpec = {
  id: "support",
  name: "Support",
  instructions: "Look up the order, then refund it if the customer asks.",
  model: "scripted",
  tools: [],
  sandbox: { mode: "none" }
};

export function build(provider: ModelProvider, approveTool: ToolApprovalHandler) {
  const built = withMiddlewareTools({ middleware: [supportMiddleware], agent });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: built.tools,
    middleware: built.middleware,
    approveTool
  });
  return { runtime, agent: built.agent, built }; // (1)
}

// Step 3: run it. The refund is not read-only, so it waits for approveTool.
export async function main(provider: ModelProvider, approveTool: ToolApprovalHandler) {
  const { runtime, agent: spec } = build(provider, approveTool);
  const result = await runtime.run(spec, { input: "Where is order 1001? Please refund it." });
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

/** A model stand-in that replays the turns it is given, so the example needs no key. */
export function scriptedModel(turns: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    seen,
    async generate(request) {
      seen.push(request);
      return turns[Math.min(seen.length - 1, turns.length - 1)]!;
    }
  };
}

if (process.argv[1] === import.meta.filename) {
  const model = scriptedModel([
    { content: "", toolCalls: [{ id: "c1", name: "order_lookup", arguments: {} }] },
    { content: "", toolCalls: [{ id: "c2", name: "order_refund", arguments: {} }] },
    { content: "Order 1001 has shipped, and I refunded it." }
  ]);
  await main(model, (request) => {
    console.log(`approval: ${request.toolName} (${request.risk ?? "none"}) yes`);
    return { approved: true };
  });
}
