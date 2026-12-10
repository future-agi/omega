// interrupt() with a checkpointer and a thread_id, as a workflow. The approval step ends the run as
// "waiting"; you keep its checkpoints under the thread id, and a later process resumes that thread
// with the decision, as Command({ resume }) does.
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflowCheckpoint
} from "@omega/core";

export const sendEmail = tool({
  name: "send_email",
  description: "Send the drafted email.",
  inputSchema: { to: "string" },
  execute: ({ to }: { to: string }) => ({ sent: true, to })
});

export const approvalFlow = defineWorkflow({
  name: "Send with approval",
  outputNodeId: "final",
  steps: [
    inputStep(),
    approvalStep("approve", { reason: "Do you approve this action?" }), // (1)
    toolStep("send", sendEmail, { arguments: { to: "{{input.to}}" } }),
    outputStep("final", {
      input: { approval: "{{nodes.approve}}", send: "{{nodes.send.content}}" }
    })
  ],
  edges: [
    workflowEdge("input", "approve"),
    workflowEdge("approve", "send", {
      kind: "branch", condition: { path: "output.approved", equals: true } // (2)
    }),
    workflowEdge("approve", "final", { kind: "fallback" }),
    workflowEdge("send", "final")
  ]
});

export const checkpointer = new Map<string, AgentWorkflowCheckpoint[]>(); // (3)

export async function start(threadId: string, to: string) {
  const saved: AgentWorkflowCheckpoint[] = [];
  const app = createOmega({ tools: [sendEmail] });
  const run = await app.runWorkflow(approvalFlow, { to }, {
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed") saved.push(event.checkpoint!); // (4)
    }
  });
  checkpointer.set(threadId, saved);
  return run;
}

export async function resume(threadId: string, to: string, approved: boolean) {
  const checkpoint = checkpointer.get(threadId)!.at(-1)!; // (5)
  const app = createOmega({ tools: [sendEmail] }); // (6)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  return runner.resume(approvalFlow.workflow, {
    input: { to },
    metadata: { workflowApprovals: { approve: approved } } // (7)
  }, { checkpoint });
}

export async function main() {
  const waiting = await start("thread-1", "alex@example.com");
  console.log(`${waiting.status}: ${JSON.stringify(waiting.output)}`);
  const done = await resume("thread-1", "alex@example.com", true);
  const { send } = done.output as { send: { to: string } };
  console.log(`${done.status}: sent to ${send.to}`);
  return { waiting, done };
}

if (process.argv[1] === import.meta.filename) await main();
