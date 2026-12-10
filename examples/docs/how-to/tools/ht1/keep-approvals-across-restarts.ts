// How-to "Keep approvals across restarts": a risky tool call is queued in a file instead of
// waiting, a person approves it later from the command line, and the next run, in a new process, is
// covered by the grant. Each `### Step` on the page includes one range of this file, in order.
import {
  FilePermissionStore,
  PermissionController,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  runAgent,
  tool
} from "@omega/core";

// Step 1: say what an approval grants, and for how long.
export const deploy = tool({
  name: "deploy",
  description: "Deploy a version of the web app to production.",
  inputSchema: { version: "string" },
  annotations: {
    approval: { mode: "always", reason: "Deploys change what customers run." }, // (1)
    permissions: [
      {
        id: "deploy.prod", // (2)
        label: "Deploy to production",
        surface: "process",
        grants: ["execute"],
        scope: "workspace",
        reason: "Ships a new version to customers.",
        risk: "high",
        duration: "until-revoked" // (3)
      }
    ]
  },
  execute: ({ version }: { version: string }) => ({ version, deployed: true })
});

// Step 2: keep requests and grants in a file.
export function approvalsIn(file: string) {
  const controller = new PermissionController(new FilePermissionStore(file)); // (1)
  return createPermissionApprovalHandler(controller);
}

// Step 3: run the agent. Each run can be a new process.
export async function main(file = ".omega/tool-permissions.json") {
  const result = await runAgent(
    {
      id: "release-bot", // (1)
      name: "Release bot",
      instructions: "Deploy what you are asked to, and report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [deploy]
    },
    "Deploy 2.4.0 to production.",
    { approveTool: approvalsIn(file), run: { userId: "ada" } } // (2)
  );
  for (const call of result.toolResults) {
    console.log(`deploy ok=${call.ok}: ${call.ok ? JSON.stringify(call.content) : call.error}`);
  }
  return result;
}

// Variation: check for a grant inside the tool, whatever the approval handler decides.
export function guardedDeploy(file: string) {
  const controller = new PermissionController(new FilePermissionStore(file));
  return createPermissionGuardedTool(deploy, controller);
}

if (process.argv[1] === import.meta.filename) await main();
