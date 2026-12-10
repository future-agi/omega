// MemoryPolicy.workingMemory with scope "user": one block shared by a user's sessions. The block's scope
// is also listed in scopes; without it the run gets no working-memory block and no update tool.
import { agent, InMemoryMemoryStore, runAgent, type MemoryPolicy } from "@omega/core";

const memory = {
  enabled: true,
  scopes: ["session", "user"],
  workingMemory: { scope: "user", template: "## Next steps\n" },
} satisfies MemoryPolicy;

export async function main() {
  const store = new InMemoryMemoryStore();
  const planner = (policy: MemoryPolicy) =>
    agent({ name: "Planner", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini", memory: policy });
  const run = { userId: "ada" };
  const withUser = await runAgent(planner(memory), "What is next?", { memory: store, run });
  const sessionOnly = await runAgent(planner({ ...memory, scopes: ["session"] }), "What is next?", { memory: store, run });
  return { withUser, sessionOnly };
}

if (process.argv[1] === import.meta.filename) await main();
