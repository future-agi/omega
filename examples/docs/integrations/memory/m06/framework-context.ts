// The Omega side of a framework integration that feeds a prompt rather than calling tools: context
// for a system prompt or a retrieval step, and conversation memory scoped to one chat session.
import {
  InMemoryMemoryStore,
  admittedMemoryRecords,
  type MemoryQuery,
  type MemoryStore
} from "@omega/memory";

export async function contextFor(store: MemoryStore, query: MemoryQuery) {
  const hits = await store.search(query); // (1)
  return hits.map((hit) => `- ${hit.record.content}`).join("\n");
}

export function sessionHistory(store: MemoryStore, sessionId: string) {
  return {
    async save(input: string, output: string) {
      const turn = { scope: "session" as const, sessionId, tags: [], importance: 0.5 };
      await store.put({ ...turn, content: `Human: ${input}\nAI: ${output}` }); // (2)
    },
    async load(lastExchanges = 10) {
      const query = { text: "", scopes: ["session" as const], sessionId };
      const records = admittedMemoryRecords(await store.list("session"), query); // (3)
      const oldestFirst = records.sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // (4)
      return oldestFirst.slice(-lastExchanges).map((record) => record.content).join("\n");
    }
  };
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const doc = { scope: "workspace" as const, workspaceId: "docs", tags: [], importance: 0.5 };
  await store.put({ ...doc, content: "Refunds are issued within 30 days." });
  const question = "How long do refunds take?";
  const query = { text: question, scopes: ["workspace" as const], workspaceId: "docs" };
  const system = await contextFor(store, { ...query, limit: 5 }); // (5)

  const monday = sessionHistory(store, "chat-monday");
  await monday.save("My name is Ana.", "Hello, Ana.");
  await monday.save("Which invoices need a second signature?", "Invoices above 50,000 USD.");
  const history = {
    monday: await monday.load(), // (6)
    tuesday: await sessionHistory(store, "chat-tuesday").load() // (7)
  };
  console.log({ system, history });
  return { system, history };
}

if (process.argv[1] === import.meta.filename) await main();
