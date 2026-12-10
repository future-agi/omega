// permissionController and permissionEnforcement: every browser tool checks for a permission
// grant before it acts, so a call without one is refused and queued for a reviewer, whatever the
// approval handler said.
import { InMemoryPermissionStore, PermissionController, runAgent } from "@omega/core";
import { createOmegaBrowserTools } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const store = new InMemoryPermissionStore();
  const controller = new PermissionController(store);
  const tools = createOmegaBrowserTools({
    permissionController: controller, // (1)
    permissionEnforcement: {
      mode: "approval-required",
      reason: "Browser use needs a grant."
    }, // (2)
    screenshot: false
  });
  const result = await runAgent(
    {
      id: "reader",
      name: "Reader",
      instructions: "Open the page and summarise it.",
      model: "openai:gpt-4o-mini",
      tools
    },
    `Summarise ${site}`,
    { approveTool: () => ({ approved: true }) } // (3)
  );
  const pending = await store.listRequests({ status: "pending" });
  const lines = [
    `browser_open: ${result.toolResults[0]!.ok ? "ran" : "refused"}`,
    `pending requests: ${pending.map((r) => `${r.toolName} (${r.reason})`).join(", ")}`
  ];
  for (const line of lines) console.log(line);
  return { result, pending, lines };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
