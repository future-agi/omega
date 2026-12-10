// A backend store behind an agent. The code is the same for every store on the backend pages:
// open the store once, pass it as `memory` to every run that should share it, close it at the end.
import { agent, runAgent, type MemoryStore } from "@omega/core";

const financeDesk = agent({
  name: "Finance desk",
  instructions: "Answer in one sentence, from memory.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["workspace", "session"], writeUserMessages: true } // (1)
});

export async function main(memory: MemoryStore) {
  await memory.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "Invoices above 50,000 USD need a second signature.",
    tags: ["finance"],
    importance: 0.8
  }); // (2)
  const run = { workspaceId: "acme", sessionId: "desk-7" }; // (3)
  const question = "Which invoices need a second signature?";
  const result = await runAgent(financeDesk, question, { memory, run }); // (4)
  return { result, session: await memory.list("session") }; // (5)
}
