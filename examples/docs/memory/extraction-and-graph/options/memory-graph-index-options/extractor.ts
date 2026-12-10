// MemoryGraphIndexOptions: `extractor` replaces the deterministic entity extractor. This one knows
// ticket ids and service names and nothing else; the index records which extractor built it.
import {
  createMemoryGraphIndex,
  MEMORY_GRAPH_UNGATED,
  normalizeEntityName,
  type MemoryEntityMention,
  type MemoryGraphExtractor,
  type MemoryRelationMention
} from "@omega/memory";

export const ticketExtractor: MemoryGraphExtractor = {
  id: "acme-tickets-v1", // (1)
  extract(text) {
    const entities: MemoryEntityMention[] = [];
    for (const match of text.matchAll(/\b(?:INC-\d{4,6}|[a-z]+-svc)\b/g)) {
      const name = match[0];
      const normalizedName = normalizeEntityName(name); // (2)
      entities.push({ kind: "identifier", name, normalizedName, at: match.index });
    }
    const [ticket, service] = [entities.find((e) => e.name.startsWith("INC-")), entities.at(-1)];
    const relations: MemoryRelationMention[] =
      ticket && service && ticket !== service
        ? [{ subject: ticket.normalizedName, predicate: "causes", object: service.normalizedName }]
        : [];
    return { entities, relations };
  }
};

const memories = [
  { id: "t1", text: "INC-40218 was raised against billing-svc after the deploy." },
  { id: "t2", text: "billing-svc depends on the ledger snapshot job." },
  { id: "t3", text: "The ledger snapshot job was moved to 03:00 UTC." }
];

export async function main() {
  const reach = async (extractor?: MemoryGraphExtractor) => {
    const index = createMemoryGraphIndex(extractor ? { extractor } : {}); // (3)
    await index.ingest(memories);
    const question = "What happened with INC-40218?";
    const expansion = await index.expand(question, { visibility: MEMORY_GRAPH_UNGATED });
    return { by: index.summary().extractorId, reached: expansion.events.map((hit) => hit.eventId) };
  };
  return { deterministic: await reach(), custom: await reach(ticketExtractor) };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
