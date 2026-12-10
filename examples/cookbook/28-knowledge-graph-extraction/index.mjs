/**
 * Cookbook 28: knowledge-graph extraction. Turn incident notes into typed entities and relations,
 * store them with the notes, read the graph back, and follow it from one note to another.
 *
 * Every ingested chunk runs through the extraction cascade: deterministic patterns and cue words
 * find and type entities and claim relations, then an optional model stage may ADD entities and
 * relations. A model entity must appear verbatim in the text, and a relation must fit the ontology's
 * domain and range, or it is demoted to a plain co-occurrence with the reason kept. Nothing a model
 * says can delete or re-type what the deterministic stages found.
 *
 * Keyless by default: a scripted model plays the extractor. With OMEGA_LIVE_VERTEX=1 Gemini on
 * Vertex AI proposes the entities and relations instead: one model call per note, two in total.
 *
 *     node examples/cookbook/28-knowledge-graph-extraction/index.mjs
 */
import { runAgent } from "@omega/core";
import {
  InMemoryMemoryStore,
  createMemoryGraphIndex,
  createModelCascadePasses,
  createModelExtractionStage,
  extractMemoryCascade,
  ingestMemoryDocument,
  MEMORY_GRAPH_UNGATED,
  memoryRecordGraphSources
} from "@omega/memory";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const ACME = { scope: "org", orgId: "acme" };

export const NOTES = [
  {
    id: "inc-2291",
    sourceUri: "https://wiki.acme.test/incidents/inc-2291",
    text:
      "INC-2291: the Nightly ETL job failed at 02:10 because the Billing Ledger database ran out of disk. " +
      "Dana Reyes owns the Nightly ETL job. Priya Nair from Globex restored the database from the 01:00 backup."
  },
  {
    id: "oncall-week-39",
    sourceUri: "https://wiki.acme.test/oncall/week-39",
    text: "Priya Nair is on call for the Billing Ledger database this week. Page her in the #db-oncall channel."
  }
];

// 1. The model, behind the cascade's one-function port: (prompt) => text. Any model works; here the
//    prompt goes to a one-turn agent. The scripted extractor answers the way a model might, including
//    two mistakes the cascade must catch: a company that is not in the text, and claims that break
//    the ontology (a database cannot own a person; "works_at" is not a declared relation).
export function modelCompletion(model) {
  return async (prompt) => {
    const result = await runAgent(
      { name: "Extractor", instructions: "You are an extraction stage. Reply with exactly one JSON object and nothing else.", model: model.id },
      prompt,
      { providers: [model] }
    );
    return result.content;
  };
}

function scriptedProposal(request) {
  const prompt = request.messages.at(-1).content;
  const proposal = prompt.includes("INC-2291")
    ? {
        entities: [{ name: "Zanzibar Freight", typeId: "organization" }, { name: "01:00 backup", typeId: "document" }],
        relations: [
          { subject: "Nightly ETL job", predicate: "requires", object: "Billing Ledger database" },
          { subject: "Billing Ledger database", predicate: "owns", object: "Dana Reyes" },
          { subject: "Priya Nair", predicate: "works_at", object: "Globex" },
          { subject: "Zanzibar Freight", predicate: "owns", object: "Nightly ETL job" }
        ]
      }
    : { entities: [], relations: [{ subject: "Priya Nair", predicate: "owns", object: "Billing Ledger database" }] };
  return { content: JSON.stringify(proposal) };
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-extractor", turns: [scriptedProposal, scriptedProposal] }, maxCalls: 2 });
}

// 2. Ingest the notes with the model stage switched on. Each note is one chunk, so one model call.
//    The receipt counts what landed; the extracted graph is stored on each record under
//    metadata.extraction, next to the text it came from.
export async function ingestNotes(store, { model = createModel(), notes = NOTES } = {}) {
  const modelStage = createModelExtractionStage({ id: model.id, complete: modelCompletion(model) });
  const receipts = [];
  for (const note of notes) {
    const document = { id: note.id, text: note.text, binding: ACME, provenance: { sourceUri: note.sourceUri, channel: "wiki", actor: "wiki-sync" } };
    receipts.push(await ingestMemoryDocument(document, { store, modelStage }));
  }
  return receipts;
}

// 3. Read the graph back. Relations name entities by id (`ent:<kind>:<folded name>`); only typed
//    entities are listed with their name and type, so an untyped endpoint's name is read off its id
//    and its casing recovered from the text. The status says how far the ontology vouched for an edge.
const nameFromId = (id) => id.split(":").slice(2).join(":");

function displayName(id, names, text) {
  if (names.has(id)) return names.get(id);
  const folded = nameFromId(id);
  const at = text.toLowerCase().indexOf(folded);
  return at < 0 ? folded : text.slice(at, at + folded.length);
}

export function knowledgeGraph(records) {
  const edges = [];
  for (const record of records) {
    const extraction = record.metadata?.extraction;
    if (extraction === undefined) continue;
    const names = new Map(extraction.entities.map((entity) => [entity.id, entity.name]));
    for (const relation of extraction.relations) {
      edges.push({
        subject: displayName(relation.subjectId, names, record.content),
        predicate: relation.predicate,
        object: displayName(relation.objectId, names, record.content),
        stage: relation.stage,
        confidence: relation.confidence,
        status: relation.claimedPredicate !== undefined ? "demoted" : relation.demotedReason !== undefined ? "unverified" : "verified",
        ...(relation.claimedPredicate !== undefined ? { claimed: relation.claimedPredicate } : {}),
        ...(relation.demotedReason !== undefined ? { reason: relation.demotedReason } : {}),
        document: record.metadata.ingest.documentId
      });
    }
  }
  return edges;
}

// 4. Follow the graph. createMemoryGraphIndex projects records onto the entities they mention, so a
//    question about one thing reaches a note that never names it, through an entity the notes share.
//    The index runs its own deterministic extractor over the text; it does not read metadata.extraction.
export async function relatedNotes(records, question) {
  const index = createMemoryGraphIndex();
  await index.ingest(memoryRecordGraphSources(records));
  const expansion = await index.expand(question, { visibility: MEMORY_GRAPH_UNGATED });
  const documentOf = new Map(records.map((record) => [record.id, record.metadata.ingest.documentId]));
  return expansion.events.map((hit) => ({ document: documentOf.get(hit.eventId), hops: hit.hops, via: nameFromId(hit.viaEntityId) }));
}

// 5. The three-pass alternative, for extraction without ingestion. Each pass asks one question; the
//    typing pass is shown only the entities the deterministic typer left untyped. Two passes here,
//    so two model calls per text. ingestMemoryDocument does not take passes, only a modelStage.
export async function extractWithPasses(text, complete) {
  const { typing, relations } = createModelCascadePasses({ id: "extractor", complete });
  return extractMemoryCascade(text, { passes: { typing, relations } });
}

if (isMain(import.meta.url)) {
  const store = new InMemoryMemoryStore();
  const receipts = await ingestNotes(store);
  for (const receipt of receipts) {
    console.log(`ingested ${receipt.documentId}: ${receipt.entityCount} entities, ${receipt.typedRelationCount} typed relations, ${receipt.demotedRelationCount} demoted`);
  }

  const records = await store.list();
  for (const record of records) {
    const stats = record.metadata.extraction.stats;
    // modelAcceptedEntities counts the entities admitted plus the types filled, so one entity can count twice.
    console.log(`  ${record.metadata.ingest.documentId}: model proposed ${stats.modelProposedEntities} entities, refused ${stats.modelRejectedUngrounded} not in the text; modelAcceptedEntities ${stats.modelAcceptedEntities} (entities admitted plus types filled)`);
  }

  console.log("graph:");
  for (const edge of knowledgeGraph(records)) {
    const why = edge.status === "demoted" ? ` (was "${edge.claimed}")` : "";
    console.log(`  ${edge.subject} -${edge.predicate}-> ${edge.object}  [${edge.stage}, ${edge.status}${why}]`);
  }

  const question = "Who is on call for the Nightly ETL job?";
  console.log(`related to "${question}":`);
  for (const hit of await relatedNotes(records, question)) console.log(`  ${hit.document}: ${hit.hops} hop(s) via "${hit.via}"`);
}
