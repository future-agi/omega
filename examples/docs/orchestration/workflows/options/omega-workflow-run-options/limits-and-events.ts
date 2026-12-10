// OmegaWorkflowRunOptions: `maxSupersteps` caps the rounds a run may take (default 64), and
// `onEvent` is awaited for every event. A handler that throws after a step finished fails the run
// once: the step already ran and is not retried.
import { createOmega, decisionStep, defineWorkflow, inputStep, tool, toolStep } from "@omega/core";

export async function main() {
  const long = defineWorkflow({
    name: "Five steps",
    steps: ["a", "b", "c", "d", "e"].map((id) => decisionStep(id))
  });
  let emails = 0;
  const send = tool({
    name: "send_email",
    description: "Send the email.",
    inputSchema: {},
    execute: () => ({ sent: ++emails })
  });
  const mail = defineWorkflow({
    name: "Mail",
    steps: [inputStep(), toolStep("send", send, { arguments: {}, retry: { maxAttempts: 3 } })]
  });

  const app = createOmega();
  const capped = await app.runWorkflow(long, null, { maxSupersteps: 3 }); // (1)
  const broken = await app.runWorkflow(mail, null, {
    onEvent: (event) => {
      if (event.kind === "workflow.step.finished" && event.nodeId === "send") {
        throw new Error("audit log unavailable"); // (2)
      }
    }
  });
  return { capped, broken, emails };
}

if (process.argv[1] === import.meta.filename) await main();
