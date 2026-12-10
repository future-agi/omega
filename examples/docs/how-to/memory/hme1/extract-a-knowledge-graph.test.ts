// The how-to's outcome: ingestion stores typed entities and relations on each record, the ontology
// is what makes the ownership edges verified, and the graph walk reaches the on-call note from a
// question that never names it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";
import { main, NOTES, relatedNotes, verifiedEdges } from "./extract-a-knowledge-graph.ts";

test("the page's output: receipts, verified edges and the related notes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "inc-2291: 5 entities, 6 typed relations, 0 demoted",
    "db-oncall: 5 entities, 2 typed relations, 0 demoted",
    "  Nightly ETL job -requires-> Billing Ledger database",
    "  Dana Reyes -owns-> Nightly ETL job",
    "  Priya Nair -owns-> Billing Ledger database",
    "related: inc-2291: 0 hop(s) via ent:proper:nightly etl",
    "related: db-oncall: 1 hop(s) via ent:proper:billing ledger"
  ]);
});

test("each record carries the extraction, stamped with the ontology that typed it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { records } = await main();
  for (const record of records) {
    const extraction = record.metadata?.extraction as { ontologyId: string; entities: { typeId: string }[] };
    assert.equal(extraction.ontologyId, "acme-ops");
    assert.ok(extraction.entities.every((entity) => typeof entity.typeId === "string"), "only typed entities are listed");
  }
});

test("with the default ontology no ownership edge is verified", async () => {
  const store = new InMemoryMemoryStore();
  for (const note of NOTES) {
    await ingestMemoryDocument({
      ...note,
      binding: { scope: "org", orgId: "acme" },
      provenance: { sourceUri: `https://wiki.acme.test/${note.id}`, channel: "wiki", actor: "sync" }
    }, { store });
  }
  const edges = verifiedEdges(await store.list("org"));
  assert.equal(edges.some((edge) => edge.includes("-owns->")), false);
});

test("the on-call note is reached only through the shared entity", async (t) => {
  t.mock.method(console, "log", () => {});
  const { records } = await main();
  const oncall = records.find((record) => record.content.startsWith("Priya Nair"))!;
  assert.equal(oncall.content.includes("Nightly ETL"), false);
  const withoutIncident = records.filter((record) => record !== records.find((r) => r.content.startsWith("The Nightly")));
  assert.deepEqual(await relatedNotes(withoutIncident, "Who can fix the Nightly ETL job?"), []);
});
