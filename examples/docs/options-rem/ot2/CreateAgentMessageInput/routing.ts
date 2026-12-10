// Options example: CreateAgentMessageInput, who a message is between and what it carries: from, to,
// intent, priority, confidentiality, taskId, conversationId, the four ref lists and metadata.
import { InMemoryAgentMailboxStore, type CreateAgentMessageInput } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const, agentId: "lead", transports: ["a2a"] };
const worker = { id: "agent:worker", kind: "agent" as const };
const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }],
    createdAt: at
  });
  const messages: CreateAgentMessageInput[] = [
    { id: "m1", timestamp: at, from: lead, to: worker, intent: "delegation", priority: "low", // (1)
      content: "Fix test_upload_retry", taskId: "task-1", conversationId: "conv-7" },
    { id: "m2", timestamp: at, from: lead, to: worker, intent: "request", priority: "urgent",
      content: "Which runner fails?", taskId: "task-1", confidentiality: "internal",
      contextRefs: ["lease-7"], memoryRefs: ["mem_42"], artifactRefs: ["log:5120"],
      traceRefs: ["trace-41"], metadata: { channel: "ci" } } // (2)
  ];
  for (const message of messages) {
    await store.appendDelivery({ sessionId: session.id, createdAt: at, message });
  }
  const next = await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at }); // (3)
  const request = await store.claimNextDelivery(
    { sessionId: session.id, intent: "request" }, worker, { now: at });
  const byTask = await store.listDeliveries({ taskId: "task-1", conversationId: "conv-7" });
  const carried = request?.message;
  return {
    from: carried?.from, // (4)
    claimedFirst: `${next?.message.id} (${next?.message.priority})`,
    claimedByIntent: carried?.id,
    byTaskAndConversation: byTask.map((delivery) => delivery.message.id),
    carried: {
      confidentiality: carried?.confidentiality,
      contextRefs: carried?.contextRefs,
      memoryRefs: carried?.memoryRefs,
      artifactRefs: carried?.artifactRefs,
      traceRefs: carried?.traceRefs,
      metadata: carried?.metadata
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
