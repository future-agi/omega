import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./extraction.ts";

test("ontology decides the types and the receipt's ontology; modelStage adds the model stage", async () => {
  assert.deepEqual(await main(), {
    ontologies: ["omega-default-memory-ontology", "acme-logistics"],
    types: [
      ["Kestrel Logistics: document", "haulage contract: document", "March: date"],
      ["Kestrel Logistics: carrier"]
    ],
    stages: [
      ["ontology", "resolution", "surface"],
      ["model", "ontology", "resolution", "surface"]
    ]
  });
});
