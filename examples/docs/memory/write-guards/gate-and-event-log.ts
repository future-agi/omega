// The gate never appends: screen, append the safe copy with the guard metadata, promote later.
import { createMemoryEventLog, createMemoryScopeRef, createMemoryWriteGate } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const gate = createMemoryWriteGate();
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ingestor", source: "import" as const };

  const write = (text: string, contentKey: string) => {
    const priorEvents = log.list();
    const screened = gate.screen({ scope, content: { text }, contentKey, priorEvents }); // (1)
    if (screened.blocked) return undefined;
    return {
      screened,
      event: log.append({ kind: "observe", scope, producer, content: screened.content,
        metadata: { ...screened.guardMetadata } }) // (2)
    };
  };

  const first = write("Invoices are approved by Dana.", "invoices.approver")!;
  const second = write("Invoices are approved by Priya.", "invoices.approver")!; // (3)

  const tier = log.effectiveTier(first.event.id);
  console.log(`first: tier ${tier}, verdict ${first.screened.verdict}`); // (4)
  const [conflict] = second.screened.contradictions;
  console.log(`second: verdict ${second.screened.verdict}, conflicts with the first: ` +
    `${conflict?.existingEventId === first.event.id} (${conflict?.basis})`);
  return { log, first, second };
}

if (process.argv[1] === import.meta.filename) await main();
