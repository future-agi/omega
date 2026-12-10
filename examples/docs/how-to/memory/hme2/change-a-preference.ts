// The variation "Change a preference" on the how-to "Remember a user". `put` always adds a record,
// so a changed preference would be recalled next to the one it replaces. Keying each preference by
// a tag lets the app delete the held value before it stores the new one.
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";

export async function setPreference(store: MemoryStore, userId: string, key: string, text: string) {
  const tag = `preference:${key}`; // (1)
  const held = (await store.list("user")).filter( // (2)
    (record) => record.ownerId === userId && record.tags.includes(tag)
  );
  for (const record of held) await store.delete(record.id); // (3)
  return store.put({
    scope: "user",
    ownerId: userId,
    kind: "preference",
    tags: ["profile", tag],
    importance: 0.8,
    content: text
  });
}

export async function main() {
  const store = new InMemoryMemoryStore();
  await setPreference(store, "alice", "seat", "Seat preference: a window seat on every flight.");
  await setPreference(store, "alice", "seat", "Seat preference: an aisle seat on every flight.");
  const concierge = agent({
    name: "Travel concierge",
    instructions: "Apply the traveller's preferences in the memory context. Reply in one sentence.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["user"] }
  });
  const question = "Book me a seat on Friday's flight to Oslo.";
  const result = await runAgent(concierge, question, { memory: store, run: { userId: "alice" } });
  return { store, result };
}

if (process.argv[1] === import.meta.filename) {
  const { result } = await main();
  const recalled = (result.memoriesRecalled ?? []).map((record) => record.content);
  console.log(`recalled: ${JSON.stringify(recalled)}`);
}
