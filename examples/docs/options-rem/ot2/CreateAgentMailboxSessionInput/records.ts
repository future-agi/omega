// Options example: CreateAgentMailboxSessionInput, the fields that describe a session's state and
// links: status, updatedAt, conversationId, taskId, traceId, evidenceRefs and metadata.
import { InMemoryAgentMailboxStore, isAgentMailboxGuardError } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const reviewer = { id: "agent:reviewer", kind: "agent" as const };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;
const note = (id: string) => ({
  id, timestamp: at("09:05"), from: lead, to: reviewer, intent: "request", content: id
} as const);

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Review the 2.4.0 release notes",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: reviewer, role: "reviewer" }],
    createdAt: at("09:00"),
    status: "paused", // (1)
    conversationId: "conv-88", // (2)
    taskId: "release-2.4.0",
    traceId: "trace-41",
    evidenceRefs: ["pr:512", " pr:512 ", ""], // (3)
    metadata: { team: "docs" }
  });
  await store.appendDelivery({
    sessionId: session.id, createdAt: at("09:05"), message: note("m1")
  });
  const touched = await store.getSession(session.id); // (4)

  const archived = await store.saveSession({
    objective: "Review the 2.3.0 release notes",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at("08:00"),
    status: "archived"
  });
  const refused = await store
    .appendDelivery({ sessionId: archived.id, message: note("m2") })
    .catch((error: unknown) => (isAgentMailboxGuardError(error) ? error.code : "other error"));
  const byTask = await store.listSessions({ taskId: "release-2.4.0" }); // (5)
  return {
    status: session.status,
    updatedAt: { saved: session.updatedAt, afterDelivery: touched?.updatedAt },
    links: {
      conversationId: session.conversationId,
      taskId: session.taskId,
      traceId: session.traceId
    },
    evidenceRefs: session.evidenceRefs,
    metadata: session.metadata,
    refused,
    byTask: byTask.map((found) => found.objective)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
