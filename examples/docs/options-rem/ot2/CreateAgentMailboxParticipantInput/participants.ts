// Options example: CreateAgentMailboxParticipantInput. endpoint and role name a participant;
// required, capabilities and metadata are recorded with it.
import {
  InMemoryAgentMailboxStore,
  type CreateAgentMailboxParticipantInput
} from "@omega/core";

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const participants: CreateAgentMailboxParticipantInput[] = [
    {
      endpoint: { id: "agent:worker", kind: "agent", name: "Upload fixer", transports: ["a2a"] },
      role: "worker", // (1)
      required: true, // (2)
      capabilities: ["typescript", "git"],
      metadata: { pool: "ci" }
    },
    { endpoint: { id: "agent:lead", kind: "human" }, role: "main" },
    { endpoint: { id: "agent:worker", kind: "agent" }, role: "reviewer" } // (3)
  ];
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    createdAt: "2026-09-25T09:00:00.000Z",
    participants
  });
  return {
    participants: session.participants, // (4)
    withWorkers: (await store.listSessions({ role: "worker" })).length,
    withReviewers: (await store.listSessions({ role: "reviewer" })).length
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
