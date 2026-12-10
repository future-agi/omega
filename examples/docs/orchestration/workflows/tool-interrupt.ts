// Pause inside a tool step. The tool calls workflowInterrupt() with a question; the run waits under
// that call's resume key, and the resume that answers it runs the tool again, where the call returns the answer.
// The pause and the resume can run in separate processes: the saved JSON is all the second process needs.
import { readFileSync, writeFileSync } from "node:fs";
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowInterrupt,
  type AgentWorkflowCheckpoint
} from "@omega/core";

export function build(refunds: string[]) {
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order once a person says yes.",
    inputSchema: { order: "string", amount: "number" },
    execute: ({ order, amount }: { order: string; amount: number }) => {
      const answer = workflowInterrupt({ ask: `Refund ${amount} USD for ${order}?` }); // (1)
      if (answer !== "yes") return { refunded: false };
      refunds.push(order); // (2)
      return { refunded: true, order, amount };
    }
  });

  const refund = defineWorkflow({
    name: "Refund with a check",
    steps: [
      inputStep(),
      toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
      outputStep("final", { inputFrom: "nodes.refund.content" })
    ]
  });
  return { refundOrder, refund };
}

type Saved = { input: { order: string }; resumeKey: string; checkpoint: AgentWorkflowCheckpoint };

export async function pause(refunds: string[]) {
  const { refundOrder, refund } = build(refunds);
  const input = { order: "A-1042" };
  const parked = await createOmega({ tools: [refundOrder] }).runWorkflow(refund, input);
  const { resumeKey } = (parked.output as { waiting: { resumeKey: string } }).waiting; // (3)
  const saved: Saved = { input, resumeKey, checkpoint: parked.checkpoints.at(-1)! };
  return { parked, json: JSON.stringify(saved) }; // store this string in a file or a database row
}

export async function resume(json: string, refunds: string[]) {
  const { input, resumeKey, checkpoint } = JSON.parse(json) as Saved;
  const { refundOrder, refund } = build(refunds);
  const app = createOmega({ tools: [refundOrder] }); // (4)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  return runner.resume(
    refund.workflow,
    { input, metadata: { workflowResumes: { [resumeKey]: "yes" } } }, // (5)
    { checkpoint }
  );
}

export async function main() {
  const refunds: string[] = [];
  const paused = await pause(refunds);
  const answered = await resume(paused.json, refunds);
  return { parked: paused.parked, answered, refunds };
}

// Run as two processes: `... tool-interrupt.ts pause <file>`, then `... tool-interrupt.ts resume <file>`.
if (process.argv[1] === import.meta.filename) {
  const [mode, file] = process.argv.slice(2);
  if (mode === "pause" && file) writeFileSync(file, (await pause([])).json);
  else if (mode === "resume" && file) {
    const refunds: string[] = [];
    const answered = await resume(readFileSync(file, "utf8"), refunds);
    console.log(JSON.stringify({ status: answered.status, output: answered.output, refunds }));
  } else await main();
}
