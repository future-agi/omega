// Keyless test for cookbook 28. Run: node --test examples/cookbook/28-knowledge-graph-extraction/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryMemoryStore, createModelExtractionStage, extractMemoryCascade } from "@omega/memory";
import { scriptedModel } from "@omega/core/testing";
import { NOTES, createModel, extractWithPasses, ingestNotes, knowledgeGraph, modelCompletion, relatedNotes } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

async function ingested(model = createModel()) {
  const store = new InMemoryMemoryStore();
  const receipts = await ingestNotes(store, { model });
  const records = await store.list();
  const byDocument = Object.fromEntries(records.map((record) => [record.metadata.ingest.documentId, record]));
  return { store, receipts, records, byDocument, model };
}

test("the model is shown the text, the ontology and what the patterns already found, once per note", async () => {
  const { model } = await ingested();
  assert.equal(model.calls, 2);
  const [first, second] = model.requests.map((request) => request.messages.at(-1).content);
  assert.equal(model.requests[0].messages[0].role, "system");
  assert.match(first, /^You are an extraction stage in a governed memory pipeline\./);
  assert.match(first, /^- person: /m);
  assert.match(first, /^- owns: .*\(subject must be one of \[person, organization\]; object must be one of \[\*\]\)$/m);
  assert.match(first, /ALREADY FOUND \(do not restate\):\n(- .+\n)*- Dana Reyes\n/);
  assert.ok(first.includes(NOTES[0].text));
  assert.ok(second.includes(NOTES[1].text));
});

test("each note is stored with its graph; the receipt counts typed and demoted relations", async () => {
  const { receipts, byDocument } = await ingested();
  const [incident, oncall] = receipts;
  assert.deepEqual(
    { id: incident.documentId, chunks: incident.chunkCount, entities: incident.entityCount, typed: incident.typedRelationCount, demoted: incident.demotedRelationCount },
    { id: "inc-2291", chunks: 1, entities: 9, typed: 3, demoted: 2 }
  );
  assert.deepEqual(incident.stages, ["model", "ontology", "resolution", "surface"]);

  const record = byDocument["inc-2291"];
  assert.equal(record.scope, "org");
  assert.equal(record.orgId, "acme");
  assert.equal(record.metadata.ingest.sourceUri, "https://wiki.acme.test/incidents/inc-2291");
  assert.equal(record.metadata.extraction.ontologyId, "omega-default-memory-ontology");
  assert.deepEqual(
    record.metadata.extraction.entities.map((entity) => [entity.name, entity.typeId, entity.evidence]),
    [["INC-2291", "symbol", "surface"], ["Nightly ETL job", "system", "pattern"], ["Billing Ledger database", "system", "pattern"], ["01:00 backup", "document", "none"]]
  );

  // The second note's model stage proposed no entity, only a relation; `stages` counts relation stages
  // too, so the receipt still says the model contributed.
  assert.deepEqual(oncall.stages, ["model", "ontology", "resolution", "surface"]);
  assert.ok(byDocument["oncall-week-39"].metadata.extraction.relations.some((relation) => relation.stage === "model"));
  assert.equal(byDocument["oncall-week-39"].metadata.extraction.entities.some((entity) => entity.stage === "model"), false);
});

test("a model entity that is not in the text is refused, and so is every relation that names it", async () => {
  const { byDocument, records } = await ingested();
  const stats = byDocument["inc-2291"].metadata.extraction.stats;
  assert.deepEqual(
    { proposed: stats.modelProposedEntities, accepted: stats.modelAcceptedEntities, notInText: stats.modelRejectedUngrounded, typed: stats.typedEntities },
    // "accepted" counts entity admissions and type admissions together: "01:00 backup" is both.
    { proposed: 2, accepted: 2, notInText: 1, typed: 4 }
  );
  assert.equal(byDocument["inc-2291"].metadata.entities.includes("01:00 backup"), true);
  assert.equal(JSON.stringify(records).toLowerCase().includes("zanzibar"), false);

  // The single-shot stage's `typeId` is applied through the ontology check: "01:00 backup", proposed as
  // a document, is stored typed, at the model's capped confidence.
  const backup = byDocument["inc-2291"].metadata.extraction.entities.find((entity) => entity.name === "01:00 backup");
  assert.deepEqual([backup.typeId, backup.stage, backup.confidence], ["document", "model", 0.5]);
});

test("the single-shot stage's types pass the same gate as the typing pass: declared types only, never a re-type", async () => {
  const stage = createModelExtractionStage({
    id: "fixture",
    complete: async () =>
      JSON.stringify({
        entities: [
          { name: "Priya Nair", typeId: "person" },
          { name: "01:00 backup", typeId: "wizard" },
          { name: "Billing Ledger database", typeId: "person" }
        ],
        relations: []
      })
  });
  const result = await extractMemoryCascade("Priya Nair restored the Billing Ledger database from the 01:00 backup.", { modelStage: stage });
  const typeOf = (name) => result.entities.find((entity) => entity.name === name)?.typeId;
  assert.equal(typeOf("Priya Nair"), "person");
  // Filling in a type does not change where the entity came from, so a receipt's `stages` cannot see it.
  assert.equal(result.entities.find((entity) => entity.name === "Priya Nair").stage, "surface");
  assert.equal(typeOf("01:00 backup"), undefined, "an undeclared type is refused");
  assert.equal(typeOf("Billing Ledger database"), "system", "the pattern stage's type is never overwritten");
});

test("model relations are admitted, demoted or left unverified by the ontology, and say why", async () => {
  const { records } = await ingested();
  const edges = knowledgeGraph(records);
  const edge = (subject, predicate, object) => edges.find((item) => item.subject === subject && item.predicate === predicate && item.object === object);

  assert.deepEqual(edge("Nightly ETL job", "requires", "Billing Ledger database"), {
    subject: "Nightly ETL job", predicate: "requires", object: "Billing Ledger database",
    stage: "model", confidence: 0.5, status: "verified", document: "inc-2291"
  });
  const domain = edge("Billing Ledger database", "co_occurs_with", "Dana Reyes");
  assert.equal(domain.status, "demoted");
  assert.equal(domain.claimed, "owns");
  assert.equal(domain.reason, 'Subject type system is outside the domain [person, organization] of "owns".');
  const undeclared = edge("Priya Nair", "co_occurs_with", "Globex");
  assert.equal(undeclared.claimed, "works_at");
  assert.equal(undeclared.reason, 'Relation "works_at" is not declared in ontology omega-default-memory-ontology@1.0.0.');
  // The pattern stage found "Dana Reyes owns ..." on its own; with Dana untyped the schema cannot judge it.
  const owns = edge("Dana Reyes", "owns", "Nightly ETL job");
  assert.deepEqual([owns.stage, owns.status, owns.confidence], ["ontology", "unverified", 0.8]);
  assert.match(owns.reason, /Subject of "owns" is untyped/);
  assert.equal(edges.length, 8);
});

test("the graph index reaches the on-call note from a question that never names its database", async () => {
  const { records } = await ingested();
  assert.equal(NOTES[1].text.includes("Nightly ETL"), false);
  assert.deepEqual(await relatedNotes(records, "Who is on call for the Nightly ETL job?"), [
    { document: "inc-2291", hops: 0, via: "nightly etl" },
    { document: "oncall-week-39", hops: 1, via: "billing ledger" }
  ]);
});

test("a model that fails, or answers with prose, costs the enrichment and never the note", async () => {
  for (const turns of [[new Error("503 from provider"), new Error("503 from provider")], ["I cannot help with that.", "Sure! Here are some entities."]]) {
    const { receipts, byDocument } = await ingested(scriptedModel({ id: "scripted-broken", turns }));
    assert.equal(receipts.length, 2);
    assert.deepEqual(receipts[0].stages, ["model", "ontology", "resolution", "surface"]);
    assert.deepEqual(receipts[0].contributingStages, ["ontology", "resolution", "surface"]);
    const incident = byDocument["inc-2291"];
    assert.equal(incident.content, NOTES[0].text);
    assert.equal(incident.metadata.extraction.relations.some((relation) => relation.stage === "model"), false);
    assert.equal(incident.metadata.extraction.stats.modelProposedEntities, 0);
  }
});

test("the three-pass alternative types what the patterns could not, and refuses an undeclared type", async () => {
  const model = scriptedModel({
    id: "scripted-passes",
    turns: [
      { content: JSON.stringify({ types: [{ name: "Dana Reyes", typeId: "person" }, { name: "Priya Nair", typeId: "person" }, { name: "Globex", typeId: "vendor" }] }) },
      { content: JSON.stringify({ relations: [{ subject: "Priya Nair", predicate: "owns", object: "Billing Ledger database" }] }) }
    ]
  });
  const result = await extractWithPasses(NOTES[0].text, modelCompletion(model));

  assert.equal(model.calls, 2);
  const typingPrompt = model.requests[0].messages.at(-1).content;
  assert.match(typingPrompt, /^You are the TYPING pass/);
  const toType = typingPrompt.split("ENTITIES TO TYPE:\n")[1].split("\n\n")[0].split("\n");
  assert.deepEqual(toType, ["- Nightly ETL", "- Billing Ledger", "- Dana Reyes", "- Priya Nair", "- Globex"]);
  assert.match(model.requests[1].messages.at(-1).content, /^- Dana Reyes \(person\)$/m);

  const typeOf = (name) => result.entities.find((entity) => entity.name === name)?.typeId;
  assert.equal(typeOf("Dana Reyes"), "person");
  assert.equal(typeOf("Priya Nair"), "person");
  assert.equal(typeOf("Globex"), undefined);
  // With Dana typed, the pattern stage's "owns" claim is now checked by the schema and verified.
  const owns = result.relations.find((relation) => relation.subjectId === "ent:proper:dana reyes" && relation.objectId === "ent:noun_phrase:nightly etl job");
  assert.deepEqual([owns.predicate, owns.conformance, owns.confidence], ["owns", "verified", 0.9]);
  assert.equal(result.stats.passFallbacks.length, 0);
});

test("gotcha: a cue word within 64 characters types a neighbour, and no model pass can re-type it", async () => {
  const text = "Dana Reyes owns the Vendor Ledger database.";
  const deterministic = await extractMemoryCascade(text);
  const dana = deterministic.entities.find((entity) => entity.name === "Dana Reyes");
  assert.deepEqual([dana.typeId, dana.typeEvidence, dana.typeMatched], ["organization", "cue", "vendor"]);

  // Every entity already has a type, so the typing pass is never asked: the one model call is the relation pass.
  const model = scriptedModel({ id: "scripted-retype", turns: [JSON.stringify({ relations: [] })] });
  const result = await extractWithPasses(text, modelCompletion(model));
  assert.equal(model.calls, 1);
  assert.match(model.requests[0].messages.at(-1).content, /^You are the RELATION pass/);
  assert.match(model.requests[0].messages.at(-1).content, /^- Dana Reyes \(organization\)$/m);
  assert.equal(result.entities.find((entity) => entity.name === "Dana Reyes").typeId, "organization");
});

test("node examples/cookbook/28-knowledge-graph-extraction/index.mjs prints the receipts, the graph and the related notes", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^ingested inc-2291: 9 entities, 3 typed relations, 2 demoted$/m);
  assert.match(run.stdout, /^ {2}inc-2291: model proposed 2 entities, refused 1 not in the text; modelAcceptedEntities 2 \(entities admitted plus types filled\)$/m);
  assert.match(run.stdout, /^ {2}Nightly ETL job -requires-> Billing Ledger database {2}\[model, verified\]$/m);
  assert.match(run.stdout, /^ {2}Billing Ledger database -co_occurs_with-> Dana Reyes {2}\[model, demoted \(was "owns"\)\]$/m);
  assert.match(run.stdout, /^ {2}oncall-week-39: 1 hop\(s\) via "billing ledger"$/m);
});
