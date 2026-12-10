// MemoryEventProducerInput: who wrote an event. `id` and `source` are required and checked; the
// other fields are optional labels, trimmed, and dropped when blank.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemoryTranslator,
  MemoryEventLogError,
  type MemoryEventProducerInput
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "team:acme", scope: "workspace", workspaceId: "acme" });

export async function main() {
  const log = createMemoryEventLog();
  const producer: MemoryEventProducerInput = {
    id: "billing-agent", // (1)
    source: "runtime",
    name: " Billing assistant ", // (2)
    agentId: "billing",
    processId: " ",
    metadata: { build: "1.4.2" }
  };
  const event = log.append({ kind: "lesson", scope, producer, content: { text: "Quote in EUR." } });

  const refused = (bad: MemoryEventProducerInput) => {
    try {
      log.append({ kind: "observe", scope, producer: bad, content: { text: "x" } });
      return "stored";
    } catch (error) {
      return (error as MemoryEventLogError).code;
    }
  };
  const view = createMemoryTranslator({ id: "acme", version: "1", scope }).translate(log);
  return {
    stored: event.producer, // (3)
    inView: `${view.entries[0]?.producerId} (${view.entries[0]?.source})`,
    blankId: refused({ id: "  ", source: "runtime" }),
    unknownSource: refused({ id: "cron", source: "scheduler" as "runtime" }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
