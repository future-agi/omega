// Ask before a tool runs. The tool declares that its calls need approval, and the run's approveTool
// handler decides each call before its body runs. This replaces LangChain's
// humanInTheLoopMiddleware, the AI SDK's toolApproval and Mastra's requireApproval.
import { runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const executeSql = tool({
  name: "execute_sql",
  description: "Run a SQL statement against the orders database.",
  inputSchema: { query: "string" },
  annotations: {
    approval: { mode: "always", reason: "SQL can change data." } // (1)
  },
  execute: ({ query }: { query: string }) => ({ query, rows: 42 })
});

export const reviewer: ToolApprovalHandler = async (request) => { // (2)
  const query = String(request.arguments.query);
  if (/^\s*select\b/i.test(query)) return { approved: true, reviewerId: "dba-bot" };
  return { approved: false, reason: "Deletes need a DBA.", reviewerId: "dba-bot" }; // (3)
};

export async function main() {
  const result = await runAgent(
    {
      name: "Orders assistant",
      instructions: "Answer questions about orders with execute_sql.",
      model: "openai:gpt-4o-mini",
      tools: [executeSql]
    },
    "How many orders are open? Then delete the cancelled ones.",
    { approveTool: reviewer } // (4)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name} ok=${call.ok} ${JSON.stringify(call.content ?? call.error)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
