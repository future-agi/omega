// Which model ports ingestion reaches: both `modelStage` and `passes` are forwarded to the cascade.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument, type MemoryIngestOptions } from "@omega/memory";

const doc = {
  id: "d",
  text: "Vega Cluster runs the nightly ETL job.",
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "file:///d.md", channel: "upload", actor: "ops" }
} as const;

test("ingestMemoryDocument calls a modelStage and the passes", async () => {
  let passRan = false;
  const spy = { id: "spy", propose: async () => ((passRan = true), []) };
  const options = { store: new InMemoryMemoryStore(), passes: { candidates: spy, typing: spy, relations: spy } };
  await ingestMemoryDocument(doc, options as MemoryIngestOptions);
  assert.equal(passRan, true);

  let stageRan = false;
  const modelStage = { id: "stage", propose: async () => ((stageRan = true), { entities: [], relations: [] }) };
  await ingestMemoryDocument(doc, { store: new InMemoryMemoryStore(), modelStage });
  assert.equal(stageRan, true);
});
