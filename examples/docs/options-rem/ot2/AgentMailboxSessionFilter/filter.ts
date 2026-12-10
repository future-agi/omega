// Options example: AgentMailboxSessionFilter. listSessions(filter) keeps the sessions that match
// every field given, oldest first; limit keeps the newest ones.
import { InMemoryAgentMailboxStore, type AgentMailboxSessionFilter } from "@omega/core";

const lead = { endpoint: { id: "agent:lead" }, role: "main" as const };
const worker = { endpoint: { id: "agent:worker" }, role: "worker" as const };
const reviewer = { endpoint: { id: "agent:reviewer" }, role: "reviewer" as const };

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  await store.saveSession({
    objective: "upload", participants: [lead, worker], createdAt: "2026-09-25T09:00:00.000Z",
    conversationId: "conv-1", taskId: "task-1", traceId: "trace-1"
  });
  const docs = await store.saveSession({
    objective: "docs", participants: [lead, reviewer], createdAt: "2026-09-25T09:10:00.000Z",
    conversationId: "conv-1", taskId: "task-2"
  });
  await store.closeSession(docs.id, { updatedAt: "2026-09-25T09:15:00.000Z" });
  await store.saveSession({
    objective: "release", participants: [lead, worker, reviewer],
    createdAt: "2026-09-25T09:20:00.000Z"
  });
  const filters: Record<string, AgentMailboxSessionFilter> = {
    "no filter": {},
    "status open": { status: "open" }, // (1)
    "participantId agent:worker": { participantId: "agent:worker" }, // (2)
    "role reviewer": { role: "reviewer" },
    "participantId worker + role reviewer": { participantId: "agent:worker", role: "reviewer" },
    "conversationId conv-1": { conversationId: "conv-1" }, // (3)
    "taskId task-2": { taskId: "task-2" },
    "traceId trace-1": { traceId: "trace-1" },
    "limit 2": { limit: 2 }, // (4)
    "limit 0": { limit: 0 }
  };
  const found: Record<string, string> = {};
  for (const [label, filter] of Object.entries(filters)) {
    const sessions = await store.listSessions(filter);
    found[label] = sessions.map((session) => session.objective).join(", ") || "(none)";
  }
  return found;
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
