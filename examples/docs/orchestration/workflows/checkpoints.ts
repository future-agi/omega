// Save every checkpoint as the run takes it, then resume after a failure. The runner awaits onEvent
// so each checkpoint is saved before the next superstep starts. Resuming from the failed checkpoint
// re-runs only the step that failed; the steps that finished are not called again.
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint
} from "@omega/core";

export async function main() {
  const calls: string[] = [];
  let courierUp = false;
  const step = (name: string, run: () => Record<string, string | number | boolean>) =>
    tool({
      name,
      description: `Checkout step: ${name}.`,
      inputSchema: { orderId: "string" },
      execute: () => {
        calls.push(name);
        return run();
      }
    });
  const order = { arguments: { orderId: "{{input.orderId}}" } };

  const checkout = defineWorkflow({
    name: "Checkout",
    steps: [
      inputStep(),
      toolStep("reserve", step("reserve_stock", () => ({ reserved: true })), order),
      toolStep("charge", step("charge_card", () => ({ charged: 42 })), order),
      toolStep("ship", step("book_courier", () => {
        if (!courierUp) throw new Error("courier API unavailable");
        return { tracking: "TRK-1" };
      }), order),
      outputStep("final", { inputFrom: "nodes.ship.content" })
    ]
  });

  const saved: AgentWorkflowCheckpoint[] = []; // (1)
  const app = createOmega();
  const first = await app.runWorkflow(checkout, { orderId: "A-1042" }, {
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed") saved.push(event.checkpoint!);
    }
  });

  courierUp = true;
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const second = await runner.resume(checkout.workflow, { input: { orderId: "A-1042" } }, {
    checkpoint: saved.at(-1)! // (2)
  });
  return { first, second, saved, calls };
}

if (process.argv[1] === import.meta.filename) await main();
