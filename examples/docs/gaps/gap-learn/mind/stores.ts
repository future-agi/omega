// Two kinds of memory in one runtime: the mind's memory is a MemoryStore, so the same four calls
// work on it and on any other store; a ranking backend has its own contract and ranks by use too.
import {
  BrainMemoryBackend,
  InMemoryMemoryStore,
  createLocalUnifiedMind,
  type MemoryStore
} from "@omega/core";

const LESSON = "Refunds over 500 dollars need a manager's approval.";

export async function main(dir: string) {
  const stores: Record<string, MemoryStore> = { // (1)
    "mind (file)": createLocalUnifiedMind(dir).memory,
    "in memory": new InMemoryMemoryStore()
  };
  for (const [name, store] of Object.entries(stores)) {
    const agentId = "support-bot";
    const lesson = { kind: "procedural", scope: "agent", agentId, content: LESSON } as const;
    await store.put({ ...lesson, tags: ["refunds"], importance: 0.8 });
    const [hit] = await store.search({ text: "refund approval", scopes: ["agent"], agentId });
    console.log(`${name.padEnd(12)} search: ${hit?.record.content}`);
  }

  const now = () => Date.parse("2026-09-27T09:00:00.000Z");
  const brain = new BrainMemoryBackend({ now }); // (2)
  const stored = await brain.store({ content: LESSON, tags: ["refunds"], importance: 0.8 });
  await brain.reinforce(stored.id); // (3)
  const [top] = await brain.retrieve("refund approval", 1);
  const terms = Object.keys(top?.breakdown ?? {}).join(", ");
  console.log(`${"brain".padEnd(12)} retrieve: ${top?.content} (${terms})`);
  return { stores, brain };
}
