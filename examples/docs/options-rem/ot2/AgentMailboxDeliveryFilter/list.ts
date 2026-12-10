// Options example: AgentMailboxDeliveryFilter. listDeliveries(filter) keeps the deliveries that
// match every field given, in sequence order.
import {
  InMemoryAgentMailboxStore,
  type AgentMailboxDeliveryFilter,
  type CreateAgentMessageInput
} from "@omega/core";

const lead = { id: "agent:lead" };
const worker = { id: "agent:worker" };
const reviewer = { id: "agent:reviewer" };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Ship 2.4.0",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at("09:00")
  });
  type Fields = Omit<CreateAgentMessageInput, "id" | "timestamp" | "content">;
  const send = (id: string, fields: Fields, extra: object = {}) =>
    store.appendDelivery({ sessionId: session.id, createdAt: at("09:00"), ...extra,
      message: { id, timestamp: at("09:00"), content: id, ...fields } });
  await send("fix", { from: lead, to: worker, intent: "delegation", taskId: "t1",
    conversationId: "c1" }, { threadId: "work-1" });
  await send("progress", { from: worker, to: lead, intent: "status", taskId: "t1" },
    { threadId: "work-1" });
  await send("review", { from: lead, to: reviewer, intent: "request", taskId: "t2",
    conversationId: "c2" });
  await send("tonight", { from: lead, to: worker, intent: "delegation" },
    { availableAt: at("22:00") });
  await send("stale", { from: lead, to: worker, intent: "delegation" }, { expiresAt: at("09:30") });
  await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:10") });

  const filters: Record<string, AgentMailboxDeliveryFilter> = {
    "no filter": {}, // (1)
    "includeExpired": { includeExpired: true },
    "now 09:00": { now: at("09:00") },
    "availableOnly": { availableOnly: true },
    "status queued": { status: "queued" }, // (2)
    "status + statuses": { status: "claimed", statuses: ["queued"] },
    "fromId lead": { fromId: "agent:lead" },
    "toId worker": { toId: "agent:worker" },
    "participantId worker": { participantId: "agent:worker" },
    "claimedById worker": { claimedById: "agent:worker" },
    "intent status": { intent: "status" },
    "taskId t1": { taskId: "t1" }, // (3)
    "conversationId c2": { conversationId: "c2" },
    "threadId work-1": { threadId: "work-1" },
    "limit 2": { limit: 2 } // (4)
  };
  const found: Record<string, string> = {};
  for (const [label, filter] of Object.entries(filters)) {
    const base = { sessionId: session.id, now: at("10:00") };
    const deliveries = await store.listDeliveries({ ...base, ...filter });
    found[label] = deliveries.map((delivery) => delivery.message.id).join(", ") || "(none)";
  }
  return found;
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
