// Before (LangChain.js v1): human-in-the-loop middleware on a SQL tool, resumed with decisions, for
// "Human in the loop" on docs/public-docs/get-started/migrate/from-langchain.md. Written for that
// page, not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against
// https://docs.langchain.com/oss/javascript/langchain/human-in-the-loop

import { createAgent, humanInTheLoopMiddleware, tool } from "langchain";
import { Command, MemorySaver } from "@langchain/langgraph";
import * as z from "zod";

export const executeSql = tool(({ query }) => JSON.stringify({ query, rows: 42 }), {
  name: "execute_sql",
  description: "Run a SQL statement against the orders database.",
  schema: z.object({ query: z.string() })
});

export async function main() {
  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Answer questions about orders with execute_sql.",
    tools: [executeSql],
    middleware: [
      humanInTheLoopMiddleware({
        interruptOn: { execute_sql: { allowedDecisions: ["approve", "reject"] } }
      })
    ],
    checkpointer: new MemorySaver()
  });
  const config = { configurable: { thread_id: "orders-1" } };
  const question = "How many orders are open? Then delete the cancelled ones.";

  let result = await agent.invoke({ messages: [{ role: "user", content: question }] }, config);
  while (result.__interrupt__?.length) {
    const { actionRequests } = result.__interrupt__[0].value;
    const decisions = actionRequests.map((request) =>
      /^\s*select\b/i.test(String(request.arguments.query))
        ? { type: "approve" as const }
        : { type: "reject" as const, message: "Deletes need a DBA." }
    );
    result = await agent.invoke(new Command({ resume: { decisions } }), config);
  }
  console.log(`answer: ${result.messages.at(-1)?.content}`);
  return result;
}
