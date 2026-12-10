// AgentSpec: `memoryConflictPolicy`. Every memory write of the run first passes a contradiction
// review. A write the review blocks is not stored; each decision is traced.
import {
  agent,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  runAgent,
  type AgentSpec
} from "@omega/core";

export async function main() {
  const base = agent({
    name: "Assistant",
    instructions: "Answer briefly.",
    model: "openai:gpt-4o-mini",
    memory: "session"
  });
  const spec: AgentSpec = { ...base.spec, memoryConflictPolicy: { mode: "strict" } }; // (1)

  const trace = new InMemoryTraceSink();
  const result = await runAgent({ spec, tools: [] }, "My order number is A-1042.", { trace });
  const decisions = trace.events
    .map((event) => event.kind)
    .filter((kind) => kind.startsWith("memory.write.")); // (2)
  return { result, decisions };
}

export async function contradicted() {
  const base = agent({
    id: "assistant",
    name: "Assistant",
    instructions: "Answer briefly.",
    model: "openai:gpt-4o-mini",
    memory: "session"
  });
  const spec: AgentSpec = { ...base.spec, memoryConflictPolicy: { mode: "strict" } };

  const memory = new InMemoryMemoryStore();
  const seen = {
    scope: "session" as const,
    sessionId: "chat-7",
    agentId: "assistant",
    tags: ["conversation"],
    importance: 0.3
  };
  const lisbon = await memory.put({ ...seen, content: "Ship order A-1042 to Lisbon." });
  const porto = await memory.put({ ...seen, content: "Ship order A-1042 to Porto." });
  await memory.createLink({ sourceId: porto.id, targetId: lisbon.id, kind: "contradicts" }); // (1)

  const trace = new InMemoryTraceSink();
  const input = { input: "Where does order A-1042 ship?", sessionId: "chat-7" };
  const result = await runAgent({ spec, tools: [] }, input, { memory, trace });
  const rejected = trace.events.filter((event) => event.kind === "memory.write.rejected"); // (2)
  return { result, rejected, stored: await memory.list() };
}

if (process.argv[1] === import.meta.filename) await main();
