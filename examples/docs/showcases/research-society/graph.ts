// A knowledge graph of what the society verified. Each verified quote is ingested with the page it
// came from; extraction types the organizations and sites it names and the relations between them.
// Nothing unverified reaches the graph, so every edge traces back to a quote a check found.
import {
  compileMemoryOntology,
  createMemoryGraphIndex,
  InMemoryMemoryStore,
  ingestMemoryDocument,
  MEMORY_GRAPH_UNGATED,
  memoryRecordGraphSources,
  type MemoryRecord
} from "@omega/memory";
import type { VerifiedClaim } from "./claims.ts";

export const TRANSIT = compileMemoryOntology({
  id: "norhaven-transit",
  version: "1.0.0",
  entityTypes: [
    { id: "organization", label: "Organization", description: "A company or public body.",
      patterns: ["^Norhaven (?:Transit|Grid)$"] },
    { id: "site", label: "Site", description: "A depot or a substation.",
      patterns: ["\\b(?:depot|substation)$"] }
  ],
  relationTypes: [
    { id: "co_occurs_with", label: "Co-occurs with", description: "Named in one quote.",
      domain: ["*"], range: ["*"], symmetric: true },
    { id: "owns", label: "Owns", description: "Who owns a site.",
      domain: ["organization"], range: ["site"] },
    { id: "requires", label: "Requires", description: "A site that needs another to run.",
      domain: ["site"], range: ["site"] }
  ]
});

type Extraction = {
  entities: { id: string; name: string }[];
  relations: { subjectId: string; predicate: string; objectId: string;
    claimedPredicate?: string; demotedReason?: string }[];
};

export async function buildGraph(claims: readonly VerifiedClaim[]) {
  const store = new InMemoryMemoryStore();
  for (const [index, claim] of claims.entries()) {
    await ingestMemoryDocument({
      id: `finding-${index + 1}`,
      text: claim.quote, // (1)
      binding: { scope: "org", orgId: "norhaven" },
      provenance: { sourceUri: claim.url, channel: "web", actor: `researcher-${claim.facet}` }
    }, { store, ontology: TRANSIT });
  }
  const records = await store.list("org");
  const edges = new Set<string>();
  for (const record of records) {
    const { entities, relations } = record.metadata?.extraction as unknown as Extraction;
    const name = new Map(entities.map((entity) => [entity.id, entity.name]));
    for (const r of relations) {
      const typed = !r.claimedPredicate && !r.demotedReason && r.predicate !== "co_occurs_with";
      if (!typed) continue; // (2)
      edges.add(`${name.get(r.subjectId)} -${r.predicate}-> ${name.get(r.objectId)}`);
    }
  }
  return { records, edges: [...edges].sort() };
}

// (1) Follow the graph from a question to the findings it reaches, and the page each came from.
export async function findingsFor(records: readonly MemoryRecord[], question: string) {
  const index = createMemoryGraphIndex();
  await index.ingest(memoryRecordGraphSources(records));
  const { entities, events } = await index.expand(question, { visibility: MEMORY_GRAPH_UNGATED });
  const name = new Map(entities.map((entity) => [entity.entityId, entity.name]));
  return events
    .map((hit) => {
      const record = records.find((r) => r.id === hit.eventId);
      const ingest = record?.metadata?.ingest as { sourceUri?: string } | undefined;
      const via = name.get(hit.viaEntityId) ?? hit.viaEntityId;
      return { hops: hit.hops, via, url: ingest?.sourceUri ?? "", text: record?.content ?? "" };
    })
    .sort((a, b) => a.hops - b.hops || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
}
