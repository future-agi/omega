// ContextVersionRepairComparisonOptions: the limits compareContextVersionRepair checks a candidate
// context record against a baseline with. The records here are built by hand; the runtime writes
// the same shape for every run.
import {
  compareContextVersionRepair,
  createContextVersionRecord,
  type AgentSpec,
  type ContextVersionRepairComparisonOptions
} from "@omega/core";
import { buildContextPack, type MemorySearchResult } from "@omega/memory";

const seats: AgentSpec = {
  id: "seats",
  name: "Seats",
  instructions: "Pick a seat.",
  model: "echo"
};
const concierge: AgentSpec = { ...seats, id: "concierge", name: "Concierge" };

function hit(id: string, content: string): MemorySearchResult {
  const at = "2026-01-01T00:00:00.000Z";
  const record = { id, scope: "global" as const, content, tags: [], importance: 0.5 };
  return { record: { ...record, createdAt: at, updatedAt: at }, score: 1 };
}

const baseline = createContextVersionRecord(
  { pack: buildContextPack([hit("m1", "Seat 14A is free.")]), agent: seats },
  { capturedAt: "2026-01-01T00:00:00.000Z" }
);
const candidate = createContextVersionRecord(
  {
    pack: buildContextPack(
      [hit("m2", "Seat 2A is free and near the front."), hit("m3", "Row 30 is closed.")],
      { maxEntries: 1 } // one result left out: omitted 1
    ),
    agent: seats,
    context: { runId: "run-2", traceId: "trace-2", agent: seats, sessionId: "chat-2" }
  },
  { capturedAt: "2026-01-02T00:00:00.000Z" }
);
const otherAgent = createContextVersionRecord(
  {
    pack: buildContextPack([hit("m1", "Seat 14A is free.")]),
    agent: concierge,
    context: {
      runId: "run-3",
      traceId: "trace-3",
      agent: concierge,
      sessionId: "chat-3",
      workspaceId: "ws-2"
    }
  },
  { capturedAt: "2026-01-03T00:00:00.000Z" }
);

function checks(after: typeof candidate, options: ContextVersionRepairComparisonOptions) {
  const comparison = compareContextVersionRepair(baseline, after, options);
  return comparison.checks.map((check) => `${check.kind}: ${check.status}`);
}

export async function main() {
  return {
    defaults: checks(candidate, {}), // (1)
    limits: checks(candidate, { // (2)
      maxEstimatedTokens: 5,
      maxOmitted: 1,
      minAddedRefs: 2,
      maxRemovedRefs: 0,
      requireSameSession: true
    }),
    otherAgent: checks(otherAgent, {}), // (3)
    otherAgentAllowed: checks(otherAgent, { requireSameAgent: false, requireSameWorkspace: false }),
    generatedAt: compareContextVersionRepair(baseline, candidate, {
      generatedAt: "2026-01-04T00:00:00.000Z" // (4)
    }).generatedAt
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
