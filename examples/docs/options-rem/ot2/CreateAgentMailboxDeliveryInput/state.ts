// Options example: CreateAgentMailboxDeliveryInput, the state fields an import or a replay sets:
// status, attempts, claimedBy, claimedAt, claimExpiresAt, acknowledgement, threadId,
// parentDeliveryId, evidenceRefs and metadata.
import { InMemoryAgentMailboxStore } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const backup = { id: "agent:backup", kind: "agent" as const };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;
const say = (id: string, from: typeof lead, to: typeof lead, intent: "delegation" | "status") =>
  ({ id, timestamp: at("09:00"), from, to, intent, content: id });

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Move the queue from the old system",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at("09:00")
  });
  const imported = await store.appendDelivery({ // (1)
    sessionId: session.id,
    createdAt: at("09:00"),
    message: say("fix-upload", lead, worker, "delegation"),
    status: "claimed",
    attempts: 1,
    claimedBy: worker,
    claimedAt: at("09:00"),
    claimExpiresAt: at("09:10"),
    threadId: "work-1",
    evidenceRefs: ["jira:OPS-7"],
    metadata: { source: "legacy-queue" }
  });
  const beforeExpiry = await store.claimNextDelivery({ sessionId: session.id }, backup, {
    now: at("09:05")
  });
  const reply = await store.appendDelivery({ // (2)
    sessionId: session.id,
    createdAt: at("09:06"),
    message: say("progress", worker, lead, "status"),
    threadId: "work-1",
    parentDeliveryId: imported.id
  });
  const closed = await store.appendDelivery({ // (3)
    sessionId: session.id,
    createdAt: at("09:00"),
    message: say("old-fix", lead, worker, "delegation"),
    status: "acknowledged",
    acknowledgement: { status: "handled", by: worker, at: at("08:30"),
      evidenceRefs: ["ci:run/5000"] }
  });
  const thread = await store.listDeliveries({ sessionId: session.id, threadId: "work-1" });
  return {
    imported: { status: imported.status, attempts: imported.attempts,
      claimedBy: imported.claimedBy },
    backupBeforeExpiry: beforeExpiry === undefined ? "nothing to claim" : beforeExpiry.message.id,
    thread: thread.map((delivery) => delivery.message.id),
    replyParent: reply.parentDeliveryId === imported.id,
    closed: {
      status: closed.status,
      acknowledgedBy: closed.acknowledgement?.by.id,
      evidenceRefs: closed.evidenceRefs // (4)
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
