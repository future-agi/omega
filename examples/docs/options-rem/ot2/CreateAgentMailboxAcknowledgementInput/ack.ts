// Options example: CreateAgentMailboxAcknowledgementInput. status decides the delivery's status; by
// must hold the claim; at, summary, evidenceRefs, artifactRefs and metadata are recorded.
import {
  InMemoryAgentMailboxStore,
  type AgentMailboxAcknowledgementStatus
} from "@omega/core";

const lead = { id: "agent:lead" };
const worker = { id: "agent:worker" };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Triage", participants: [{ endpoint: lead, role: "main" }], createdAt: at("09:00")
  });
  const statuses: AgentMailboxAcknowledgementStatus[] =
    ["received", "handled", "declined", "blocked", "failed"];
  const outcome: Record<string, string> = {};
  for (const status of statuses) { // (1)
    const sent = await store.appendDelivery({ sessionId: session.id, createdAt: at("09:00"),
      evidenceRefs: ["issue:88"],
      message: { id: status, timestamp: at("09:00"), from: lead, to: worker, intent: "request",
        content: status } });
    await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:01") });
    const done = await store.acknowledgeDelivery(sent.id, { status, by: worker, at: at("09:02") });
    outcome[status] = done.status;
  }
  const sent = await store.appendDelivery({ sessionId: session.id, createdAt: at("09:00"),
    evidenceRefs: ["issue:89"],
    message: { id: "fix", timestamp: at("09:00"), from: lead, to: worker, intent: "delegation",
      content: "Fix it" } });
  await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:03") });
  const done = await store.acknowledgeDelivery(sent.id, {
    status: "handled",
    by: worker, // (2)
    at: at("09:30"), // (3)
    summary: "Added a retry",
    evidenceRefs: ["ci:run/5120"], // (4)
    artifactRefs: ["patch:upload-retry.diff"],
    metadata: { minutes: 27 }
  });
  const reclaim = await store.claimNextDelivery({ sessionId: session.id }, worker, {
    now: at("10:00") });
  return {
    outcome,
    handled: {
      updatedAt: done.updatedAt,
      acknowledgement: done.acknowledgement,
      evidenceRefs: done.evidenceRefs
    },
    claimableAgain: reclaim === undefined ? "no" : reclaim.message.id
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
