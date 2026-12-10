// Tenancy and identity: one app, one memory store, one user-scoped fact. The run that carries the
// matching userId recalls it; a run for another user, and a run with no userId, recall nothing.
import { agent, createOmega, createProviderFromModel, InMemoryMemoryStore } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  await memory.put({
    scope: "user", // (1)
    ownerId: "alice",
    content: "Alice is on the Pro plan, billed yearly.",
    tags: ["billing"],
    importance: 0.8
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    agents: [
      agent({
        name: "Billing helper",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: { enabled: true, scopes: ["user"] } // (2)
      })
    ]
  });

  const runs = [];
  for (const userId of ["alice", "bob", undefined]) {
    const result = await app.run("Which plan am I on?", userId ? { userId } : {}); // (3)
    console.log(`${userId ?? "no userId"}: recalled ${result.memoriesRecalled?.length ?? 0}`);
    runs.push(result);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
