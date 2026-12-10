// MemoryWriteConflictPolicy.allowMissingEndpoints, maxClusterSize and reviewerId.
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  createOmega,
  type AgentSpec,
  type MemoryWriteConflictPolicy
} from "@omega/core";

type Shape = "dangling link" | "six versions";

async function storeShaped(shape: Shape) {
  const memory = new InMemoryMemoryStore();
  const note = (content: string) =>
    memory.put({ scope: "session", sessionId: "s-1", content, tags: [], importance: 0.5 });
  if (shape === "dangling link") {
    const fact = await note("The office opens at 9am.");
    await memory.createLink({ sourceId: fact.id, targetId: "mem_gone", kind: "updates" }); // (1)
  } else {
    let previous = await note("Opening hours, version 1.");
    for (let version = 2; version <= 6; version += 1) {
      const next = await note(`Opening hours, version ${version}.`);
      await memory.createLink({ sourceId: next.id, targetId: previous.id, kind: "updates" }); // (2)
      previous = next;
    }
  }
  return memory;
}

async function chatOnce(shape: Shape, memoryConflictPolicy: MemoryWriteConflictPolicy) {
  const memory = await storeShaped(shape);
  const desk: AgentSpec = {
    id: "desk", name: "Front desk", instructions: "Answer questions.", model: "echo",
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true },
    memoryConflictPolicy
  };
  const trace = new InMemoryTraceSink();
  await createOmega({ agents: [desk], memory, trace }).run("desk", "Hours?", { sessionId: "s-1" });
  const gate = trace.events.find((event) => event.kind.startsWith("memory.write."));
  return { gate: gate?.kind, reviewId: String(gate?.data.reviewId) };
}

export async function main() {
  const cases: Array<[string, Shape, MemoryWriteConflictPolicy]> = [
    ["dangling link, defaults", "dangling link", {}],
    ["dangling link, allowMissingEndpoints", "dangling link",
      { allowMissingEndpoints: true }], // (3)
    ["six versions, strict", "six versions", { mode: "strict" }],
    ["six versions, maxClusterSize 5", "six versions",
      { mode: "strict", maxClusterSize: 5 }], // (4)
    ["six versions, maxClusterSize 5, reviewerId", "six versions",
      { mode: "strict", maxClusterSize: 5, reviewerId: "ops-lead" }] // (5)
  ];
  const results: Record<string, { gate: string | undefined; reviewId: string }> = {};
  for (const [label, shape, policy] of cases) {
    results[label] = await chatOnce(shape, policy);
    console.log(`${label}: ${results[label]!.gate}`);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
