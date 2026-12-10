// The run identity fields: userId, orgId and workspaceId decide which tenant-bound records recall
// may return, and sessionId names the session. Set them from your authentication, never the chat.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const put = (scope: "user" | "org" | "workspace", id: Record<string, string>, content: string) =>
    memory.put({ scope, ...id, content, tags: [], importance: 0.5 });
  await put("user", { ownerId: "ada" }, "Ada wants refund updates by email.");
  await put("org", { orgId: "acme" }, "Acme refund policy: full refund within 30 days.");
  await put("workspace", { workspaceId: "support" }, "Support handles refund calls.");

  const desk = agent({
    name: "Refund desk",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["user", "org", "workspace"] }
  });
  const question = "What is the refund policy?";
  const ada = await runAgent(desk, question, {
    memory,
    run: { userId: "ada", orgId: "acme", workspaceId: "support", sessionId: "desk-7" } // (1)
  });
  const bob = await runAgent(desk, question, {
    memory,
    run: { userId: "bob", orgId: "acme" } // (2)
  });
  const anonymous = await runAgent(desk, question, { memory }); // (3)
  return { ada, bob, anonymous };
}

if (process.argv[1] === import.meta.filename) await main();
