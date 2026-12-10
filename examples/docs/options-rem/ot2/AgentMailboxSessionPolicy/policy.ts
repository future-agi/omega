// Options example: AgentMailboxSessionPolicy. The store records the policy on the session and in
// its identity, and enforces each of its fields.
import {
  InMemoryAgentMailboxStore,
  createAgentMailboxSession,
  isAgentMailboxGuardError,
  type AgentMailboxSessionPolicy,
  type AgentMessageIntent
} from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

export async function main() {
  const policy: AgentMailboxSessionPolicy = {
    maxPendingDeliveries: 1,
    requireAcknowledgement: true,
    defaultClaimLeaseMs: 60_000,
    maxDeliveryAttempts: 1,
    allowedIntentKinds: ["delegation"],
    metadata: { owner: "platform" }
  };
  const input = {
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" as const }],
    createdAt: at("09:00")
  };
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({ ...input, policy }); // (1)
  const send = (id: string, intent: AgentMessageIntent) =>
    store.appendDelivery({
      sessionId: session.id,
      createdAt: at("09:00"),
      message: { id, timestamp: at("09:00"), from: lead, to: worker, intent, content: id }
    });
  const refusal = (attempt: Promise<unknown>) =>
    attempt.then(() => "accepted", (error) => (isAgentMailboxGuardError(error) ? error.code : "other"));
  await send("task-1", "delegation");
  const refused = {
    secondTask: await refusal(send("task-2", "delegation")), // (2)
    statusNote: await refusal(send("note-1", "status"))
  };
  const claim = (now: string) =>
    store.claimNextDelivery({ sessionId: session.id }, worker, { now });
  const first = await claim(at("09:01"));
  const closeWhileOwed = await refusal(store.closeSession(session.id, { updatedAt: at("09:02") })); // (3)
  const again = await claim(at("09:07")); // (4)
  const deadLetter = (await store.getDelivery(first!.id))?.metadata?.deadLetter;
  const closed = await store.closeSession(session.id, { updatedAt: at("09:08") });
  return {
    stored: session.policy,
    refused,
    firstLeaseEnds: first?.claimExpiresAt,
    closeWhileOwed,
    claimedAgain: again !== undefined,
    deadLetter,
    closed: closed.status,
    policyChangesTheId: createAgentMailboxSession(input).id !== session.id // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
