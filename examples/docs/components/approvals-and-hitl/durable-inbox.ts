// A durable approval inbox: a gated call with no grant is queued in a file and refused for now; a
// person approves the request later, and the next run's call is covered by the grant.
import {
  createPermissionApprovalHandler,
  FilePermissionStore,
  PermissionController,
  runAgent,
  tool
} from "@omega/core";

export const deploy = tool({
  name: "deploy",
  description: "Deploy a version of the web app to production.",
  inputSchema: { version: "string" },
  annotations: {
    risk: "high",
    approval: { mode: "always" },
    permissions: [
      {
        id: "deploy.prod", // (1)
        label: "Deploy to production",
        surface: "process",
        grants: ["execute"],
        scope: "workspace",
        reason: "Ships a new version to customers.",
        risk: "high",
        duration: "until-revoked" // (2)
      }
    ]
  },
  execute: ({ version }: { version: string }) => ({ version, deployed: true })
});

export function openInbox(storePath: string) {
  const controller = new PermissionController(new FilePermissionStore(storePath)); // (3)
  return { controller, approveTool: createPermissionApprovalHandler(controller) };
}

export async function runOnce(storePath: string) {
  const { approveTool } = openInbox(storePath);
  return runAgent(
    {
      id: "release-bot", // (4)
      name: "Release bot",
      instructions: "Deploy what you are asked to, and report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [deploy]
    },
    "Deploy 2.4.0 to production.",
    { approveTool, run: { userId: "ada" } } // (5)
  );
}

export async function main(storePath: string) {
  const first = await runOnce(storePath); // queued, refused for now
  const { controller } = openInbox(storePath);
  const [pending] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(pending!.id, {
    reviewerId: "ops-lead", // (6)
    reason: "Change window is open."
  });
  const second = await runOnce(storePath); // covered by the grant
  return { first, pending: pending!, second };
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv[2] ?? ".omega/tool-permissions.json");
}
