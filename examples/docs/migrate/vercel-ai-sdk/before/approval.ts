// Before (AI SDK 7): toolApproval, then a second call with the approval responses, for "Tool
// approval" on docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page,
// not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling
// and https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-text (responseMessages)

import { openai } from "@ai-sdk/openai";
import {
  generateText,
  isStepCount,
  tool,
  type ModelMessage,
  type ToolApprovalResponse
} from "ai";
import { z } from "zod";

const executeSql = tool({
  description: "Run a SQL statement against the orders database.",
  inputSchema: z.object({ query: z.string() }),
  execute: async ({ query }) => ({ query, rows: 42 })
});

export async function main() {
  const messages: ModelMessage[] = [
    { role: "user", content: "How many orders are open? Then delete the cancelled ones." }
  ];
  for (;;) {
    const result = await generateText({
      model: openai("gpt-4o-mini"),
      instructions: "Answer questions about orders with execute_sql.",
      tools: { execute_sql: executeSql },
      toolApproval: { execute_sql: "user-approval" },
      stopWhen: isStepCount(5),
      messages
    });
    messages.push(...result.responseMessages);

    const approvals: ToolApprovalResponse[] = [];
    for (const part of result.content) {
      if (part.type !== "tool-approval-request") continue;
      const { query } = part.toolCall.input as { query: string };
      const approved = /^\s*select\b/i.test(query);
      approvals.push({
        type: "tool-approval-response",
        approvalId: part.approvalId,
        approved,
        ...(approved ? {} : { reason: "Deletes need a DBA." })
      });
    }
    if (approvals.length === 0) return console.log(`answer: ${result.text}`);
    messages.push({ role: "tool", content: approvals });
  }
}
