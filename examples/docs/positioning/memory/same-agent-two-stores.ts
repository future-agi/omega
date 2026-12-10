// The memory landing page's scale example: one agent, one function, two stores. The same code runs
// on the in-process store a small loop starts with and on PostgreSQL with pgvector, and the model
// is shown the same memory from both.
import {
  agent,
  InMemoryMemoryStore,
  PgVectorMemoryStore,
  runAgent,
  type MemoryStore,
  type PgVectorStoreOptions
} from "@omega/core";

const accountDesk = agent({
  name: "Account desk",
  instructions: "Answer in one sentence, from memory.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["workspace"] } // (1)
});

async function askAbout(memory: MemoryStore) { // (2)
  const note = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.8 };
  const notes = [
    await memory.put({ ...note, content: "Acme's contract needs 60 days' notice to cancel." }),
    await memory.put({ ...note, content: "Acme pays invoices by bank transfer, never by card." })
  ];
  const run = { workspaceId: "acme" };
  const question = "How much notice does Acme need to cancel?";
  const result = await runAgent(accountDesk, question, { memory, run });
  for (const saved of notes) await memory.delete(saved.id);
  return result;
}

const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://localhost";
const POSTGRES = { psql: { connectionString: DATABASE_URL } };

export async function main(postgres: PgVectorStoreOptions = POSTGRES) {
  const postgresStore = await PgVectorMemoryStore.open(postgres); // (3)
  const stores: [string, MemoryStore][] = [
    ["in-process", new InMemoryMemoryStore()],
    ["pgvector", postgresStore]
  ];
  const recalls: string[] = [];
  const results = [];
  for (const [name, store] of stores) {
    const result = await askAbout(store);
    const recalled = result.memoriesRecalled?.map((record) => record.content) ?? [];
    console.log(`${name.padEnd(11)}recalled ${recalled.length}, first: ${recalled[0]}`);
    console.log(`${name.padEnd(11)}answer: ${result.content}`);
    recalls.push(JSON.stringify(recalled));
    results.push(result);
  }
  console.log(`same recall on both stores: ${recalls[0] === recalls[1]}`);
  await postgresStore.close();
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
