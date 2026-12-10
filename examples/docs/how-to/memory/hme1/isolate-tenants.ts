// How-to: isolate tenants. One store and one agent serve two companies. Every record carries the
// tenant id its scope requires, every run passes the caller's ids, and recall admits a record only
// when the ids match.
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore, memoryAdmissionVerdict, type MemoryStore } from "@omega/memory";

export async function seedHelpdesk(store: MemoryStore) {
  const note = { tags: ["helpdesk"], importance: 0.7 };
  return {
    acmePolicy: await store.put({ ...note, scope: "org", orgId: "acme", // (1)
      content: "Acme refund policy: full refund within 30 days." }),
    globexPolicy: await store.put({ ...note, scope: "org", orgId: "globex",
      content: "Globex refund policy: store credit within 14 days." }),
    aliceNote: await store.put({ ...note, scope: "user", ownerId: "alice", // (2)
      content: "Alice wants refund updates by email." }),
    danNote: await store.put({ ...note, scope: "user", ownerId: "dan",
      content: "Dan wants refund updates by phone." }),
    hours: await store.put({ ...note, scope: "global", // (3)
      content: "Support hours: 09:00 to 17:00 UTC." })
  };
}

export const helpdesk = agent({
  name: "Helpdesk",
  instructions: "Answer the customer's question from the memory context in two sentences.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["global", "org", "user"], topK: 5 } // (1)
});

export const QUESTION = "What is your refund policy, and what are your support hours?";

export async function ask(store: MemoryStore, caller: { userId: string; orgId?: string }) {
  const result = await runAgent(helpdesk, QUESTION, { memory: store, run: caller }); // (1)
  return (result.memoriesRecalled ?? []).map((record) => record.content).join(" | ");
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const seeded = await seedHelpdesk(store);
  console.log(`alice@acme: ${await ask(store, { userId: "alice", orgId: "acme" })}`);
  console.log(`dan@globex: ${await ask(store, { userId: "dan", orgId: "globex" })}`);
  console.log(`alice, no orgId: ${await ask(store, { userId: "alice" })}`);

  const verdict = memoryAdmissionVerdict(seeded.globexPolicy, {
    text: "", scopes: ["org"], orgId: "acme", ownerId: "alice" // (1)
  });
  console.log(`Globex policy for alice@acme: admitted=${verdict.admitted}, gate=${verdict.gate}`);
  return { store, seeded };
}

if (process.argv[1] === import.meta.filename) await main();
