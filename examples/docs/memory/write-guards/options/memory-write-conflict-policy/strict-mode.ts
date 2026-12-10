// MemoryWriteConflictPolicy.mode and maxOpenContradictions: gate the runtime's automatic memory
// writes on the open contradictions already in the store.
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  createOmega,
  type AgentSpec,
  type MemoryWriteConflictPolicy
} from "@omega/core";

export async function chatOnce(memoryConflictPolicy?: MemoryWriteConflictPolicy) {
  const memory = new InMemoryMemoryStore();
  const note = (content: string) =>
    memory.put({ scope: "session", sessionId: "s-1", content, tags: [], importance: 0.5 });
  const early = await note("The office opens at 8am.");
  const late = await note("The office opens at 9am.");
  await memory.createLink({ sourceId: early.id, targetId: late.id, kind: "contradicts" }); // (1)

  const desk: AgentSpec = {
    id: "desk",
    name: "Front desk",
    instructions: "Answer questions about the office.",
    model: "echo", // (2)
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true },
    ...(memoryConflictPolicy !== undefined ? { memoryConflictPolicy } : {})
  };
  const trace = new InMemoryTraceSink();
  await createOmega({ agents: [desk], memory, trace })
    .run("desk", "When does the office open?", { sessionId: "s-1" });

  const gate = trace.events.find((event) => event.kind.startsWith("memory.write."));
  const written = (await memory.list()).length > 2;
  return { written, gate: gate?.kind ?? "not consulted", reason: String(gate?.data.reason ?? "") };
}

export async function main() {
  const results = {
    "no policy": await chatOnce(), // (3)
    "review": await chatOnce({ mode: "review" }), // (4)
    "strict": await chatOnce({ mode: "strict" }), // (5)
    "strict, maxOpenContradictions 1": await chatOnce({ mode: "strict", maxOpenContradictions: 1 })
  };
  for (const [label, { written, gate }] of Object.entries(results)) {
    console.log(`${label}: user message written ${written}, trace ${gate}`);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
