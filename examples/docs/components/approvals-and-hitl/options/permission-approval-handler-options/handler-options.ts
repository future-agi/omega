// PermissionApprovalHandlerOptions: what a queued request carries, and what the model is told.
import {
  createPermissionApprovalHandler,
  InMemoryPermissionStore,
  PermissionController,
  runAgent,
  tool
} from "@omega/core";

export const rotateKey = tool({
  name: "rotate_key",
  description: "Rotate the API key of a service.",
  inputSchema: { service: "string" },
  annotations: { risk: "critical", approval: { mode: "always" } },
  execute: ({ service }: { service: string }) => ({ service, rotated: true })
});

export async function main() {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const approveTool = createPermissionApprovalHandler(controller, {
    metadata: { channel: "#security" }, // (1)
    pendingReason: "Queued for the security on-call. Tell the user it is pending." // (2)
  });
  const result = await runAgent(
    {
      name: "Ops agent",
      instructions: "Do what you are asked, and say what is pending.",
      model: "openai:gpt-4o-mini",
      tools: [rotateKey]
    },
    "Rotate the billing service key.",
    { approveTool }
  );
  const [queued] = await controller.store.listRequests({ status: "pending" });
  return { result, queued: queued! };
}

if (process.argv[1] === import.meta.filename) await main();
