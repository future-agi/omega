// The variation "Clear or cap a conversation" on the how-to "Remember a conversation". `topK`
// caps what one run recalls, not what the store keeps, so the app deletes a conversation's records
// when it ends. Each turn opens a new FileMemoryStore over the same file, as the page's steps do.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, runAgent } from "@omega/core";
import { FileMemoryStore, type MemoryStore } from "@omega/memory";

export async function clearConversation(store: MemoryStore, sessionId: string) {
  const records = (await store.list("session")).filter( // (1)
    (record) => record.sessionId === sessionId
  );
  for (const record of records) await store.delete(record.id); // (2)
  return records.length;
}

export const tripAssistant = agent({
  name: "Trip assistant",
  instructions:
    "Answer from the memory context if it holds the answer; otherwise say you have nothing noted.",
  model: "openai:gpt-4o-mini",
  memory: {
    enabled: true,
    scopes: ["session"],
    writeUserMessages: true,
    writeAssistantMessages: true,
    topK: 5
  }
});

export async function main() {
  const path = join(await mkdtemp(join(tmpdir(), "omega-clear-")), "memory.json");
  const turn = (sessionId: string, input: string) =>
    runAgent(tripAssistant, input, { memory: new FileMemoryStore(path), run: { sessionId } });
  await turn("trip-1", "My flight to Lisbon leaves at 07:40 from gate B12.");
  await turn("trip-2", "My hotel in Porto is the Grande.");
  const cleared = await clearConversation(new FileMemoryStore(path), "trip-1");
  const after = await turn("trip-1", "Which gate does my flight leave from?");
  return { path, cleared, after };
}

if (process.argv[1] === import.meta.filename) {
  const { cleared, after } = await main();
  const recalled = after.memoriesRecalled?.length ?? 0;
  console.log(`cleared ${cleared} records; the next turn recalled ${recalled}`);
}
