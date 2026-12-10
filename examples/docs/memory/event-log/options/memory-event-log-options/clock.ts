// MemoryEventLogOptions: `now`, the clock that stamps `recordedAt` on an event that has none.
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

export async function main() {
  const log = createMemoryEventLog({ now: () => "2026-09-25T09:00:00.000Z" }); // (1)
  const stamped = log.append({ kind: "observe", scope, producer, content: { text: "a" } });
  const backdated = log.append({
    kind: "observe",
    scope,
    producer,
    content: { text: "b" },
    recordedAt: "2026-01-01T00:00:00.000Z" // (2)
  });
  return { stamped: stamped.recordedAt, backdated: backdated.recordedAt };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
