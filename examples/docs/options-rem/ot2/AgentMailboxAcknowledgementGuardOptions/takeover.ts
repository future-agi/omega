// Options example: AgentMailboxAcknowledgementGuardOptions. Only the agent holding a claim may
// acknowledge it; takeover lets another agent do so, with a reason that is recorded.
import { InMemoryAgentMailboxStore, isAgentMailboxGuardError } from "@omega/core";

const lead = { id: "agent:lead" };
const worker = { id: "agent:worker" };
const backup = { id: "agent:backup" };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;
const refusal = (error: unknown) => (isAgentMailboxGuardError(error) ? error.code : "other error");

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at("09:00")
  });
  const send = (id: string) => store.appendDelivery({ sessionId: session.id, createdAt: at("09:00"),
    message: { id, timestamp: at("09:00"), from: lead, to: worker, intent: "delegation",
      content: id } });
  const claim = (by: typeof worker, now: string, leaseMs?: number) =>
    store.claimNextDelivery({ sessionId: session.id }, by, leaseMs ? { now, leaseMs } : { now });
  const work = await send("fix-upload");
  await claim(worker, at("09:00"), 60_000);

  const handled = { status: "handled" as const, by: backup, at: at("09:05") };
  const afterExpiry = await store.acknowledgeDelivery(work.id, handled).catch(refusal); // (1)
  const blankReason = await store
    .acknowledgeDelivery(work.id, handled, { takeover: { reason: "  " } })
    .catch(refusal);
  const taken = await store.acknowledgeDelivery(work.id, handled, { // (2)
    takeover: { reason: "agent:worker lost its VM", at: at("09:06") }
  });

  const other = await send("fix-download");
  await claim(worker, at("09:10"), 60_000);
  const reclaimed = await claim(backup, at("09:12"));
  const honest = await store.acknowledgeDelivery(other.id, { ...handled, at: at("09:13") }); // (3)
  return {
    afterExpiry,
    blankReason,
    taken: { status: taken.status, claimedBy: taken.claimedBy?.id, claimedAt: taken.claimedAt,
      takeover: taken.metadata?.["claimTakeover"] },
    reclaimedThenAcknowledged: `${reclaimed?.claimedBy?.id} ${honest.status}`
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
