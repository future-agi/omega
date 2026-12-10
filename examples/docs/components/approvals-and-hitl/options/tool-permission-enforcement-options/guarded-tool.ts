// ToolPermissionEnforcementOptions: a grant check inside the tool itself, independent of approveTool.
import {
  createPermissionGuardedTool,
  InMemoryPermissionStore,
  PermissionController,
  runAgent,
  tool,
  type ToolPermissionEnforcementOptions
} from "@omega/core";

export const exportData = tool({
  name: "export_data",
  description: "Export the customer table as CSV.",
  inputSchema: { table: "string" },
  annotations: {
    risk: "medium",
    approval: { mode: "on-risk" },
    permissions: [
      {
        id: "data.export",
        label: "Export customer data",
        surface: "filesystem",
        grants: ["read"],
        scope: "workspace",
        reason: "Customer data leaves the database.",
        risk: "medium",
        duration: "session"
      }
    ]
  },
  execute: ({ table }: { table: string }) => ({ table, rows: 1200 })
});

// Ask for a grant whenever the tool declares permissions, even when approveTool is not asked.
export const signOff: ToolPermissionEnforcementOptions = {
  mode: "all-permissions", // (1)
  reason: "Exports need a data-protection sign-off.", // (2)
  metadata: { team: "dpo" },
  pendingReason: "Waiting for the data-protection officer." // (3)
};

export async function main(
  options: ToolPermissionEnforcementOptions = signOff,
  controller = new PermissionController(new InMemoryPermissionStore())
) {
  const guarded = createPermissionGuardedTool(exportData, controller, options); // (4)
  const result = await runAgent(
    {
      id: "analyst",
      name: "Analyst",
      instructions: "Export what you are asked to.",
      model: "openai:gpt-4o-mini",
      tools: [guarded]
    },
    "Export the customers table.",
    { run: { sessionId: "session-1" } } // (5)
  );
  return { result, controller };
}

if (process.argv[1] === import.meta.filename) await main();
