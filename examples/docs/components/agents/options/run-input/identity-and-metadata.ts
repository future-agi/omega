// RunInput: `sessionId`, `userId`, `orgId`, `workspaceId` and `metadata`. They reach every tool on
// its context and name the run's session, so a tool can act for the right user and tenant.
import { runAgent, tool } from "@omega/core";

export async function main() {
  const whoAmI = tool({
    name: "who_am_i",
    description: "Report who the run acts for.",
    execute: (_input, context) => ({
      sessionId: context.sessionId,
      userId: context.userId ?? null,
      orgId: context.orgId ?? null,
      workspaceId: context.workspaceId ?? null,
      metadata: context.metadata ?? null
    })
  });

  const support = {
    name: "Support",
    instructions: "Call who_am_i.",
    model: "openai:gpt-4o-mini",
    tools: [whoAmI]
  };
  return runAgent(
    support,
    {
      input: "Who am I?",
      sessionId: "chat-7", // (1)
      userId: "user-42",
      orgId: "acme",
      workspaceId: "emea-support",
      metadata: { channel: "web" } // (2)
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
