// Pause until a value arrives from outside. The wait step parks the run; a resume that carries the
// value under the step's resume key continues it, and later steps read the value from the state.
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  waitStep
} from "@omega/core";

export async function main() {
  const askCustomer = tool({
    name: "ask_customer",
    description: "Email the customer a question.",
    inputSchema: { ticket: "string" },
    execute: ({ ticket }: { ticket: string }) => ({ sent: `Which order is ${ticket} about?` })
  });

  const support = defineWorkflow({
    name: "Clarify a ticket",
    steps: [
      inputStep(),
      toolStep("ask", askCustomer, { arguments: { ticket: "{{input.ticket}}" } }),
      waitStep("reply", {
        resumeKey: "customer-reply", // (1)
        reason: "Waiting for the customer to answer the email."
      }),
      outputStep("final", {
        input: { ticket: "{{input.ticket}}", answer: "{{nodes.reply.value}}" } // (2)
      })
    ]
  });

  const app = createOmega();
  const input = { ticket: "T-77" };
  const parked = await app.runWorkflow(support, input);

  // Later, in the process that receives the email:
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const answered = await runner.resume(
    support.workflow,
    { input, metadata: { workflowResumes: { "customer-reply": "Order A-1042." } } }, // (3)
    { checkpoint: parked.checkpoints.at(-1)! }
  );
  return { parked, answered };
}

if (process.argv[1] === import.meta.filename) await main();
