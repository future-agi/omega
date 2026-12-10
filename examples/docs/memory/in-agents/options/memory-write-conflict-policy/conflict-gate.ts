// AgentSpec.memoryConflictPolicy: a gate on the automatic writes. It reviews the contradiction and
// supersession links among the records the write's identity can see, and may skip the write.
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

/** One run over two facts joined by a `contradicts` link; returns how many records it stored. */
export async function storedWith(policy: MemoryWriteConflictPolicy, { deleteOne = false } = {}) {
  const memory = new InMemoryMemoryStore();
  const fact = (content: string) =>
    memory.put({ scope: "global", content, tags: [], importance: 0.5 });
  const early = await fact("The office opens at 08:00.");
  const late = await fact("The office opens at 09:00.");
  await memory.createLink({ sourceId: late.id, targetId: early.id, kind: "contradicts" }); // (1)
  if (deleteOne) await memory.delete(early.id); // (2)

  const spec = { ...officeHelper.spec, memoryConflictPolicy: policy }; // (3)
  const gated = { ...officeHelper, spec };
  const run = { sessionId: "s1" };
  const result = await runAgent(gated, "When does the office open?", { memory, run });
  return result.memoriesWritten.length;
}

export async function main() {
  const withDeletedEnd = { deleteOne: true };
  return {
    review: await storedWith({ mode: "review" }), // (4)
    strict: await storedWith({ mode: "strict" }),
    strictWithBudget: await storedWith({ mode: "strict", maxOpenContradictions: 5 }),
    missingEndpoint: await storedWith({ mode: "review" }, withDeletedEnd),
    missingAllowed: await storedWith(
      { mode: "review", allowMissingEndpoints: true },
      withDeletedEnd
    )
  };
}

if (process.argv[1] === import.meta.filename) await main();
