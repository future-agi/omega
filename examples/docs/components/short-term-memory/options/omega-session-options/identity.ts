// OmegaSessionOptions, identity group: id / sessionId, userId, orgId, workspaceId and metadata.
// Every run of the session carries them, and a tool reads them from its context.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const whoAmI = tool({
    name: "who_am_i",
    description: "Report who is asking.",
    execute: (_input, context) => ({
      sessionId: context.sessionId,
      userId: context.userId ?? null,
      orgId: context.orgId ?? null,
      workspaceId: context.workspaceId ?? null,
      metadata: context.metadata ?? null
    })
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Desk",
        instructions: "Call who_am_i, then answer.",
        model: "openai:gpt-4o-mini",
        tools: [whoAmI]
      })
    ]
  });

  const chat = app.session({
    id: "desk-42", // (1)
    userId: "ada",
    orgId: "acme",
    workspaceId: "support",
    metadata: { channel: "web", page: "home" } // (2)
  });
  const run = await chat.run("Who am I?", { metadata: { page: "billing" } });
  const json = await chat.runJson("Where am I? Answer as JSON.", {
    output: { type: "object", properties: { page: { type: "string" } }, required: ["page"] }
  }); // (3)

  const generated = app.session().id; // (4)
  const both = app.session({ sessionId: "from-sessionId", id: "from-id" }).id;
  return { seen: run.toolResults[0]?.content, runSessionId: run.sessionId, json, generated, both };
}

if (process.argv[1] === import.meta.filename) await main();
