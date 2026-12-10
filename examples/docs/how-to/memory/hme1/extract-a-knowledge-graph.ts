// How-to: extract a knowledge graph. Describe your domain in an ontology, ingest notes so that
// extraction stores typed entities and relations on each record, read the verified edges back, and
// follow the graph from a question to a note that never names what the question asks about.
import {
  compileMemoryOntology,
  createMemoryGraphIndex,
  InMemoryMemoryStore,
  ingestMemoryDocument,
  MEMORY_GRAPH_UNGATED,
  memoryRecordGraphSources,
  type MemoryRecord
} from "@omega/memory";

export const OPS = compileMemoryOntology({
  id: "acme-ops",
  version: "1.0.0",
  entityTypes: [
    { id: "system", label: "System", description: "A job or database the team runs.",
      patterns: ["\\b(?:job|database)$"] }, // (1)
    { id: "person", label: "Person", description: "Someone in the staff directory.",
      patterns: ["^(?:Dana Reyes|Priya Nair)$"] } // (2)
  ],
  relationTypes: [
    { id: "co_occurs_with", label: "Co-occurs with", description: "Named in one note.",
      domain: ["*"], range: ["*"], symmetric: true },
    { id: "owns", label: "Owns", description: "Who answers for a system.",
      domain: ["person"], range: ["system"] },
    { id: "requires", label: "Requires", description: "A system that needs another.",
      domain: ["system"], range: ["system"] } // (3)
  ]
});

export const NOTES = [
  { id: "inc-2291", text: "The Nightly ETL job depends on the Billing Ledger database. " +
    "Dana Reyes owns the Nightly ETL job." },
  { id: "db-oncall", text: "Priya Nair owns the Billing Ledger database. " +
    "Page her in the #db-oncall channel." }
];

export async function ingestNotes(store: InMemoryMemoryStore) {
  for (const note of NOTES) {
    const receipt = await ingestMemoryDocument({
      ...note,
      binding: { scope: "org", orgId: "acme" },
      provenance: { sourceUri: `https://wiki.acme.test/${note.id}`, channel: "wiki", actor: "sync" }
    }, { store, ontology: OPS }); // (1)
    console.log(`${receipt.documentId}: ${receipt.entityCount} entities, ` +
      `${receipt.typedRelationCount} typed relations, ${receipt.demotedRelationCount} demoted`);
  }
}

type Extraction = {
  entities: { id: string; name: string; typeId: string }[];
  relations: { subjectId: string; predicate: string; objectId: string;
    claimedPredicate?: string; demotedReason?: string }[];
};

export function verifiedEdges(records: readonly MemoryRecord[]) {
  const edges: string[] = [];
  for (const record of records) {
    const { entities, relations } = record.metadata?.extraction as unknown as Extraction; // (1)
    const name = new Map(entities.map((entity) => [entity.id, entity.name]));
    for (const relation of relations) {
      if (relation.claimedPredicate || relation.demotedReason) continue; // (2)
      edges.push(`${name.get(relation.subjectId)} -${relation.predicate}-> ` +
        `${name.get(relation.objectId)}`);
    }
  }
  return edges;
}

export async function relatedNotes(records: readonly MemoryRecord[], question: string) {
  const index = createMemoryGraphIndex();
  await index.ingest(memoryRecordGraphSources(records)); // (1)
  const { events } = await index.expand(question, { visibility: MEMORY_GRAPH_UNGATED });
  const documentOf = (id: string) =>
    (records.find((record) => record.id === id)?.metadata?.ingest as { documentId: string })
      .documentId;
  return events.map((hit) => `${documentOf(hit.eventId)}: ${hit.hops} hop(s) via ` +
    `${hit.viaEntityId}`); // (2)
}

export async function main() {
  const store = new InMemoryMemoryStore();
  await ingestNotes(store);
  const records = await store.list("org");
  for (const edge of verifiedEdges(records)) console.log(`  ${edge}`);
  const question = "Who can fix the Nightly ETL job?";
  for (const hit of await relatedNotes(records, question)) console.log(`related: ${hit}`);
  return { store, records };
}

if (process.argv[1] === import.meta.filename) await main();
