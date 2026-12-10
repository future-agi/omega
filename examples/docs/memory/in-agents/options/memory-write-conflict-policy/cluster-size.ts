// MemoryWriteConflictPolicy.maxClusterSize and reviewerId. Three versions of one fact joined by two
// `updates` links form one cluster of 2 links: no contradiction, so only the size budget can block.
import {
  agent,
  InMemoryMemoryStore,
  runAgent,
  type MemoryWriteConflictPolicy
} from "@omega/core";

const officeHelper = agent({
  name: "Office helper",
  instructions: "Answer in one sentence.",
  model: "openai:gpt-4o-mini",
  memory: {
    enabled: true,
    scopes: ["global"],
    writeUserMessages: true,
    writeAssistantMessages: true
  }
});

/** One run over three versions of a fact; returns how many records it stored. */
export async function storedWith(policy: MemoryWriteConflictPolicy) {
  const memory = new InMemoryMemoryStore();
  const fact = (content: string) =>
    memory.put({ scope: "global", content, tags: [], importance: 0.5 });
  const v1 = await fact("The office opens at 07:00.");
  const v2 = await fact("The office opens at 08:00.");
  const v3 = await fact("The office opens at 09:00.");
  await memory.createLink({ sourceId: v2.id, targetId: v1.id, kind: "updates" }); // (1)
  await memory.createLink({ sourceId: v3.id, targetId: v2.id, kind: "updates" });

  const gated = { ...officeHelper, spec: { ...officeHelper.spec, memoryConflictPolicy: policy } };
  const result = await runAgent(gated, "When does the office open?", {
    memory,
    run: { sessionId: "s1" }
  });
  return result.memoriesWritten.length;
}

export async function main() {
  return {
    strict: await storedWith({ mode: "strict" }), // (2)
    strictSize1: await storedWith({ mode: "strict", maxClusterSize: 1 }), // (3)
    reviewSize1: await storedWith({ mode: "review", maxClusterSize: 1 }),
    withReviewer: await storedWith({ mode: "strict", reviewerId: "ops-lead" }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) await main();
