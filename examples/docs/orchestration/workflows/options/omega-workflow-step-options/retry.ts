// OmegaWorkflowStepOptions: `retry` runs a failing step again. maxAttempts counts every attempt;
// backoffMs waits between them. Each retry is reported as a workflow.step.retrying event.
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";

export async function main() {
  let calls = 0;
  const flaky = tool({
    name: "fetch_rates",
    description: "Fetch today's exchange rates.",
    inputSchema: {},
    execute: () => {
      calls += 1;
      if (calls < 3) throw new Error(`rates service busy (call ${calls})`);
      return { eur: 0.92 };
    }
  });

  const flow = (maxAttempts: number) =>
    defineWorkflow({
      name: "Rates",
      steps: [
        inputStep(),
        toolStep("rates", flaky, { arguments: {}, retry: { maxAttempts, backoffMs: 20 } }), // (1)
        outputStep()
      ]
    });

  const retried: string[] = [];
  const app = createOmega();
  const once = await app.runWorkflow(flow(1), null); // (2)
  calls = 0;
  const thrice = await app.runWorkflow(flow(3), null, {
    onEvent: (event) => {
      if (event.kind === "workflow.step.retrying") retried.push(event.error!);
    }
  });
  return { once, thrice, retried };
}

if (process.argv[1] === import.meta.filename) await main();
