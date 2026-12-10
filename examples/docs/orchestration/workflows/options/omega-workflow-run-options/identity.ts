// OmegaWorkflowRunOptions: `sessionId`, `userId`, `workspaceId` and `metadata` are the identity
// every step runs under. A tool step reads them from its context; agent steps run with them.
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";

export async function main() {
  const whoAmI = tool({
    name: "who_am_i",
    description: "Report the identity the step runs under.",
    inputSchema: {},
    execute: (_input: object, context) => ({
      sessionId: context.sessionId,
      userId: context.userId ?? null,
      workspaceId: context.workspaceId ?? null,
      plan: context.metadata?.plan ?? null
    })
  });
  const flow = defineWorkflow({
    name: "Identity",
    steps: [
      inputStep(),
      toolStep("who", whoAmI, { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.who.content" })
    ]
  });

  const app = createOmega();
  const identified = await app.runWorkflow(flow, null, {
    sessionId: "support-chat-9", // (1)
    userId: "user-42",
    workspaceId: "acme",
    metadata: { plan: "enterprise" } // (2)
  });
  const anonymous = await app.runWorkflow(flow, null); // (3)
  return { identified, anonymous };
}

if (process.argv[1] === import.meta.filename) await main();
