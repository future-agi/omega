// approvalRequired: the host adds an approval step to calls the tools' own policies let through.
import {
  runAgent,
  tool,
  type ToolApprovalHandler,
  type ToolCall,
  type ToolDefinition
} from "@omega/core";

export function createTools(ran: string[]) {
  return [
    tool({
      name: "read_file",
      description: "Read a file.",
      inputSchema: { path: "string" },
      annotations: { readOnly: true },
      execute: ({ path }: { path: string }) => {
        ran.push("read_file");
        return { path, text: "hello" };
      }
    }),
    tool({
      name: "save_note",
      description: "Save a note for later.",
      inputSchema: { text: "string" },
      annotations: { approval: { mode: "never" } },
      execute: ({ text }: { text: string }) => {
        ran.push("save_note");
        return { saved: text };
      }
    }),
    tool({
      name: "delete_file",
      description: "Delete a file.",
      inputSchema: { path: "string" },
      annotations: { approval: { mode: "always", reason: "Deletes cannot be undone." } },
      execute: ({ path }: { path: string }) => {
        ran.push("delete_file");
        return { deleted: path };
      }
    })
  ];
}

// Plan mode: anything not declared read-only needs a person, whatever its own policy says.
export function planMode(tool: ToolDefinition | undefined, call: ToolCall) { // (1)
  if (tool?.annotations?.readOnly === true) return undefined;
  return `Plan mode: ${call.name} may change something.`;
}

export const refuseInPlanMode: ToolApprovalHandler = (request) => ({ // (2)
  approved: false,
  reason: request.reason
});

export async function main() {
  const ran: string[] = [];
  const result = await runAgent(
    {
      name: "Planner",
      instructions: "Plan the cleanup. Do not change anything yet.",
      model: "openai:gpt-4o-mini",
      tools: createTools(ran)
    },
    "Tidy up the notes folder.",
    { approvalRequired: planMode, approveTool: refuseInPlanMode } // (3)
  );
  return { result, ran };
}

if (process.argv[1] === import.meta.filename) await main();
