// Options example: CreateAgentMailboxSessionInput, the fields that make a session's identity:
// objective, participants, createdAt and id.
import { InMemoryAgentMailboxStore, type CreateAgentMailboxSessionInput } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const input: CreateAgentMailboxSessionInput = {
    objective: "Fix the flaky upload test", // (1)
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }],
    createdAt: "2026-09-25T09:00:00.000Z" // (2)
  };
  const first = await store.saveSession(input);
  const again = await store.saveSession({ ...input, metadata: { retry: true } }); // (3)
  const named = await store.saveSession({ ...input, id: "upload-flake" }); // (4)
  const conflict = await store
    .saveSession({ ...input, id: "upload-flake", objective: "Fix the download test" })
    .catch((error: Error) => error.message.split(":")[0]); // (5)
  const blank = await store
    .saveSession({ objective: "  ", participants: input.participants })
    .catch((error: Error) => error.message);
  const nobody = await store
    .saveSession({ objective: "Fix it", participants: [] })
    .catch((error: Error) => error.message);
  return {
    derivedId: first.id,
    savedAgain: { sameSession: again.id === first.id, metadata: again.metadata ?? null },
    named: named.id,
    conflict,
    blank,
    nobody,
    sessions: (await store.listSessions()).map((session) => session.id)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
