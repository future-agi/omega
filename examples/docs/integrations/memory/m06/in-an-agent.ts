// A backend store behind an agent. The agent code is the same for every store on the backend pages:
// open the store once, pass it as `memory` to every run that should share it, close it at the end.
import { agent, runAgent, type MemoryStore } from "@omega/core";

const supportDesk = agent({
  name: "Support desk",
  instructions: "Answer in one sentence, from memory.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["workspace", "session"], writeUserMessages: true } // (1)
});

export async function main(memory: MemoryStore) {
  await memory.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "Refunds above 500 EUR need a manager's approval.",
    tags: ["support"],
    importance: 0.8
  }); // (2)
  const run = { workspaceId: "acme", sessionId: "chat-7" }; // (3)
  const question = "Which refunds need a manager's approval?";
  const result = await runAgent(supportDesk, question, { memory, run }); // (4)
  return { result, session: await memory.list("session") }; // (5)
}
