// The variation "Recall by meaning" on the how-to "Remember a user". A store with an embedder adds
// the similarity of meaning to recall, so a profile fact that shares no word with the question is
// still recalled. `topics` stands in for a real embedder, so the example needs no account.
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore, type MemoryEmbedder, type MemoryStore } from "@omega/memory";

const TOPICS = [
  ["lunch", "dinner", "food", "meal", "meals", "vegetarian"],
  ["seat", "window", "aisle"]
];

/** A toy embedder: one number per topic, counting the text's words in that topic. */
export const topics: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function askAboutLunch(memory: MemoryStore) {
  await memory.put({
    scope: "user",
    ownerId: "alice",
    kind: "preference",
    tags: ["profile"],
    importance: 0.8,
    content: "Meal preference: vegetarian meals only."
  });
  const concierge = agent({
    name: "Travel concierge",
    instructions: "Apply the traveller's preferences in the memory context. Reply in one sentence.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["user"] }
  });
  const question = "What should I order for lunch on the train?"; // (1)
  return runAgent(concierge, question, { memory, run: { userId: "alice" } });
}

export async function main() {
  return askAboutLunch(new InMemoryMemoryStore({ embedder: topics })); // (2)
}

if (process.argv[1] === import.meta.filename) {
  for (const embedder of [null, topics]) {
    const result = await askAboutLunch(new InMemoryMemoryStore({ embedder }));
    const recalled = (result.memoriesRecalled ?? []).map((record) => record.content);
    console.log(`${embedder?.id ?? "no embedder"}: recalled ${JSON.stringify(recalled)}`);
  }
}
