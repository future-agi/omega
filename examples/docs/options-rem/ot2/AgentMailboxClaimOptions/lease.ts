// Options example: AgentMailboxClaimOptions. leaseMs is how long a claim holds, now is the time of
// the claim, and metadata is merged onto the claimed delivery.
import { InMemoryAgentMailboxStore } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const backup = { id: "agent:backup", kind: "agent" as const };

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    createdAt: "2026-09-25T09:00:00.000Z",
    participants: [
      { endpoint: lead, role: "main" },
      { endpoint: worker, role: "worker" },
      { endpoint: backup, role: "worker" }
    ]
  });
  await store.appendDelivery({
    sessionId: session.id,
    createdAt: "2026-09-25T09:00:00.000Z",
    message: { id: "msg-1", timestamp: "2026-09-25T09:00:00.000Z", from: lead, to: worker,
      intent: "delegation", content: "Fix test_upload_retry" }
  });
  const next = { sessionId: session.id };

  const claimed = await store.claimNextDelivery(next, worker, {
    leaseMs: 60_000, // (1)
    now: "2026-09-25T09:01:00.000Z", // (2)
    metadata: { host: "ci-7" } // (3)
  });
  const whileHeld = await store.claimNextDelivery(next, backup, {
    now: "2026-09-25T09:01:30.000Z" // (4)
  });
  const afterExpiry = await store.claimNextDelivery(next, backup, {
    now: "2026-09-25T09:02:00.000Z" // (5)
  });
  return {
    claimed: {
      claimedBy: claimed?.claimedBy?.id,
      claimExpiresAt: claimed?.claimExpiresAt,
      attempts: claimed?.attempts,
      metadata: claimed?.metadata
    },
    whileHeld: whileHeld === undefined ? "nothing to claim" : whileHeld.id,
    afterExpiry: {
      claimedBy: afterExpiry?.claimedBy?.id,
      claimExpiresAt: afterExpiry?.claimExpiresAt,
      attempts: afterExpiry?.attempts
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
