// MemoryPolicy.kinds: recall only records of these kinds. A record with no kind, such as every
// automatic conversation record, is then excluded.
import { agent, InMemoryMemoryStore, runAgent, type MemoryKind } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const fact = (content: string, kind?: MemoryKind) =>
    memory.put({
      scope: "user",
      ownerId: "ada",
      content,
      tags: [],
      importance: 0.5,
      ...(kind ? { kind } : {})
    });
  await fact("Ada likes aisle seats.", "preference");
  await fact("Ada had window seats to Oslo.", "episodic");
  await fact("Ada asked about seats yesterday."); // no kind

  const seatHelper = (kinds?: MemoryKind[]) =>
    agent({
      name: "Seat helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: { enabled: true, scopes: ["user"], ...(kinds ? { kinds } : {}) }
    });
  const run = { userId: "ada" };
  const ask = (kinds?: MemoryKind[]) =>
    runAgent(seatHelper(kinds), "Which seats do I like?", { memory, run });
  const every = await ask();
  const preferences = await ask(["preference"]); // (1)
  return { every, preferences };
}

if (process.argv[1] === import.meta.filename) await main();
