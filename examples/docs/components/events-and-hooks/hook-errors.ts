// A hook that throws: onToolExecutionStarted and onToolExecutionSettled are observers, so their
// errors are traced and the run goes on. Every other hook, and the trace sink, fails the run.
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type OmegaRuntimeRunOptions
} from "@omega/core";

export async function runWith(hooks: OmegaRuntimeRunOptions) {
  let refunds = 0;
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      refunds += 1;
      return { orderId, refunded: true };
    }
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(refundOrder),
    trace
  });
  const agent = {
    id: "refunds",
    name: "Refund desk",
    instructions: "Refund the order the user names.",
    model: provider.id,
    tools: ["refund_order"]
  };
  const outcome = await runtime.run(agent, { input: "Refund order A-1042." }, hooks).then(
    (result) => `finished: ${result.content}`,
    (error: Error) => `rejected: ${error.message}`
  );
  const failedHooks = trace.events.filter((event) => event.kind === "tool.lifecycle_hook.failed");
  return { outcome, refunds, failedHooks: failedHooks.length };
}

export async function main() {
  const boom = () => {
    throw new Error("dashboard is down");
  };
  const observer = await runWith({ onToolExecutionStarted: boom }); // (1)
  const gate = await runWith({ onToolResult: boom }); // (2)
  console.log(`onToolExecutionStarted throws: ${observer.outcome} (refunds: ${observer.refunds})`);
  console.log(`onToolResult throws: ${gate.outcome} (refunds: ${gate.refunds})`);
  return { observer, gate };
}

if (process.argv[1] === import.meta.filename) await main();
