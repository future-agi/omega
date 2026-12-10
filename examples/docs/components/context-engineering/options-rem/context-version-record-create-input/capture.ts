// ContextVersionRecordCreateInput: what a context record says about one assembled memory pack.
// createContextVersionRecord builds the record; a registry's capture builds and stores it.
import {
  agent,
  buildContextPack,
  createContextVersionRecord,
  InMemoryContextVersionRegistry,
  InMemoryMemoryStore
} from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const content = "Ada wants a window seat.";
  await memory.put({ scope: "user", ownerId: "ada", content, tags: [], importance: 0.8 });
  const results = await memory.search({ text: "seat", scopes: ["user"], ownerId: "ada", limit: 3 });
  const pack = buildContextPack(results, { query: "seat", tokenBudget: 200 });
  const { spec } = agent({ id: "seats", name: "Seats", instructions: "Pick a seat." });

  const run = { runId: "run_1", traceId: "trace_1", sessionId: "chat-7", userId: "ada" };
  const input = {
    pack, // (1)
    agent: spec, // (2)
    context: { ...run, agent: spec },
    source: "eval" as const, // (3)
    capture: "rendered" as const, // (4)
    label: "window-seat-case",
    metadata: { suite: "seats-v1" }
  };
  const capturedAt = "2026-09-01T09:00:00.000Z";
  const record = createContextVersionRecord(input, { capturedAt }); // (5)
  const summaryOnly = createContextVersionRecord({ pack, agent: spec }); // (6)

  const registry = new InMemoryContextVersionRegistry();
  await registry.capture(input);
  await registry.capture(input); // (7)
  return { record, summaryOnly, stored: await registry.list() };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
