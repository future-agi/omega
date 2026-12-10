// SpawnAgentProcessInput: what a process row records at spawn, and which budget dimensions the
// kernel checks when spend is recorded.
import { createAgentProcessKernel } from "@omega/core";

export async function main() {
  let clock = Date.parse("2026-09-27T09:00:00Z");
  const kernel = createAgentProcessKernel({ now: () => clock });
  const record = kernel.spawn({
    id: "voice-1", // (1)
    kind: "realtime",
    identity: { role: "phone-agent", duty: "answer billing calls", authority: "support-tier-1" },
    permissions: ["billing:read", " billing:read ", "tickets:write"], // (2)
    budget: { maxRealtimeMinutes: 10, maxWallMs: 60_000 }, // (3)
    policy: { killOnBudgetExceeded: true },
    agentId: "billing-voice",
    sessionId: "call-8812",
    parentProcessId: "desk",
    host: "node-eu-2",
    metadata: { campaign: "renewals" }
  });
  console.log(`${record.kind} ${record.ref.id}: permissions ${record.permissions.join(", ")}`);
  const { agentId, sessionId, host } = record.ref;
  console.log(`ref: agent ${agentId}, session ${sessionId}, host ${host}`);
  kernel.start("voice-1");
  clock += 90_000; // (4)
  const afterWall = kernel.recordSpend("voice-1", { realtimeMinutes: 1.5 });
  const { status, spend, endReasonCategory } = afterWall;
  console.log(`after 90 s: ${status}, wallMs ${spend.wallMs} (${endReasonCategory})`);
  return { record, afterWall };
}

if (process.argv[1] === import.meta.filename) await main();
