// A custom event store: three synchronous methods. The log still validates, numbers, hashes and
// derives tiers; the store only keeps sealed events and hands them back in `seq` order.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  type MemoryEvent,
  type MemoryEventStore
} from "@omega/memory";

export function arrayEventStore(rows: MemoryEvent[] = []): MemoryEventStore {
  return {
    load: () => ({ events: [...rows] }), // (1)
    append: (event) => void rows.push(event), // (2)
    close: () => {} // (3)
  };
}

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

export async function main() {
  const rows: MemoryEvent[] = [];
  const log = createMemoryEventLog({ eventStore: arrayEventStore(rows) });
  log.append({ kind: "observe", scope, producer, content: { text: "one" } });
  const head = log.append({ kind: "observe", scope, producer, content: { text: "two" } });

  const replayed = createMemoryEventLog({ eventStore: arrayEventStore(rows) }); // (4)
  const last = replayed.list().at(-1);
  return {
    stored: rows.length,
    replayed: replayed.list().length,
    chain: replayed.verifyChain(),
    sameHead: last?.eventHash === head.eventHash
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
