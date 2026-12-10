import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compileMemoryOntology,
  createModelExtractionStage,
  defaultMemoryOntology,
  extractMemoryCascade,
  ingestMemoryDocument,
  InMemoryMemoryStore,
  type MemoryExtractionModelInput,
  type MemoryExtractionModelStage
} from "@omega/memory";
import { glossaryStage, main } from "./stage.ts";

test("the stage adds the terms the deterministic pass missed; a type the ontology lacks is left off", async () => {
  assert.deepEqual(await main(), [
    "Pallets: surface, untyped",
    "cross-dock: surface, untyped",
    "north yard: model, site",
    "cold store: model, untyped"
  ]);
});

const text = "Pallets leave the cross-dock at six and wait in north yard or cold store.";

test("propose sees the source text, the untyped surface entities and the cascade's ontology", async () => {
  let seen: MemoryExtractionModelInput | undefined;
  const spy: MemoryExtractionModelStage = {
    id: "spy",
    async propose(input) {
      seen = input;
      return glossaryStage.propose(input);
    }
  };
  await extractMemoryCascade(text, { modelStage: spy });
  assert.equal(seen?.text, text);
  assert.deepEqual(
    seen?.known.map((entity) => [entity.name, entity.stage, entity.typeId]),
    [
      ["Pallets", "surface", undefined],
      ["cross-dock", "surface", undefined]
    ]
  );
  assert.equal(seen?.ontology.id, defaultMemoryOntology().id);
});

test("a name that is not in the text is refused; a name already known adds no entity", async () => {
  const proposer = (names: string[]): MemoryExtractionModelStage => ({
    id: "fixed",
    async propose() {
      return { entities: names.map((name) => ({ name })), relations: [] };
    }
  });
  const invented = await extractMemoryCascade(text, { modelStage: proposer(["Lisbon depot"]) });
  assert.equal(invented.stats.modelRejectedUngrounded, 1);
  assert.equal(invented.entities.some((entity) => entity.name === "Lisbon depot"), false);

  const repeated = await extractMemoryCascade(text, { modelStage: proposer(["cross-dock"]) });
  assert.equal(repeated.entities.filter((entity) => entity.normalizedName === "cross-dock").length, 1);
  assert.equal(repeated.entities.find((entity) => entity.normalizedName === "cross-dock")?.stage, "surface");
});

test("changing the known entities inside propose changes nothing in the result", async () => {
  const vandal: MemoryExtractionModelStage = {
    id: "vandal",
    async propose(input) {
      for (const entity of input.known) (entity as { name: string }).name = "changed";
      return { entities: [], relations: [] };
    }
  };
  const result = await extractMemoryCascade(text, { modelStage: vandal });
  assert.deepEqual(result.entities.map((entity) => entity.name), ["Pallets", "cross-dock"]);
});

test("a propose that throws fails the cascade and the ingest; createModelExtractionStage catches its complete", async () => {
  const failing: MemoryExtractionModelStage = {
    id: "failing",
    async propose() {
      throw new Error("glossary service down");
    }
  };
  await assert.rejects(extractMemoryCascade(text, { modelStage: failing }), /glossary service down/);

  const store = new InMemoryMemoryStore();
  const doc = {
    id: "yard",
    text,
    binding: { scope: "global" },
    provenance: { sourceUri: "u", channel: "upload", actor: "ops" }
  } as const;
  await ingestMemoryDocument(doc, { store });
  assert.equal((await store.list("global")).length, 1);
  await assert.rejects(ingestMemoryDocument(doc, { store, modelStage: failing }), /glossary service down/);
  assert.equal((await store.list("global")).length, 1, "a failed extraction leaves the stored document as it was");

  const guarded = createModelExtractionStage({
    id: "guarded",
    complete: async () => {
      throw new Error("timeout");
    }
  });
  const result = await extractMemoryCascade(text, { modelStage: guarded });
  assert.deepEqual(result.entities.map((entity) => entity.name), ["Pallets", "cross-dock"]);
});

test("a typeId the ontology lacks is dropped; a declared one types the entity at evidence none, 0.5", async () => {
  const ontology = compileMemoryOntology({
    id: "logistics",
    version: "1",
    entityTypes: [{ id: "site", label: "Site", description: "A yard or depot." }],
    relationTypes: []
  });
  const stage: MemoryExtractionModelStage = {
    id: "fixed",
    async propose() {
      return { entities: [{ name: "north yard", typeId: "site" }, { name: "cold store", typeId: "freezer" }], relations: [] };
    }
  };
  const { entities } = await extractMemoryCascade(text, { ontology, modelStage: stage });
  const byName = Object.fromEntries(entities.map((e) => [e.name, [e.typeId, e.typeEvidence, e.confidence]]));
  assert.deepEqual(byName["north yard"], ["site", "none", 0.5]);
  assert.deepEqual(byName["cold store"], [undefined, undefined, 0.5]);
});
