// ContextVersionRecordFilter: which stored context records list() and latest() return.
import {
  agent,
  buildContextPack,
  createContextVersionRecord,
  InMemoryContextVersionRegistry
} from "@omega/core";

const RUNS = [
  { runId: "run_1", sessionId: "chat-7", userId: "ada", source: "runtime", at: "09:00" },
  { runId: "run_2", sessionId: "chat-7", userId: "ada", source: "runtime", at: "09:05" },
  { runId: "run_3", sessionId: "chat-9", userId: "ada", source: "eval", at: "09:10" },
  { runId: "run_4", sessionId: "chat-9", userId: "bo", source: "eval", at: "09:15" }
] as const;

export async function main() {
  const registry = new InMemoryContextVersionRegistry();
  const pack = buildContextPack([], { query: "seat" });
  const { spec } = agent({ id: "seats", name: "Seats", instructions: "Pick a seat." });
  for (const run of RUNS) {
    const context = { ...run, traceId: `trace_${run.runId}`, agent: spec };
    const input = { pack, agent: spec, context, source: run.source, label: `case-${run.userId}` };
    const capturedAt = `2026-09-01T${run.at}:00.000Z`;
    await registry.save(createContextVersionRecord(input, { capturedAt }));
  }
  const runIds = (records: { runId?: string }[]) => records.map((record) => record.runId);

  return {
    session: runIds(await registry.list({ sessionId: "chat-7" })), // (1)
    adaEvals: runIds(await registry.list({ userId: "ada", source: "eval" })), // (2)
    newestTwo: runIds(await registry.list({ limit: 2 })), // (3)
    latestForAda: (await registry.latest({ label: "case-ada" }))?.runId, // (4)
    none: runIds(await registry.list({ workspaceId: "ws-1" })) // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
