import { describe, expect, it, vi } from "vitest";
import { extractMemoryCascade } from "../extract/cascade.js";
import { createModelExtractionStage } from "../extract/model-stage.js";
import type { CandidatePass, MemoryExtractionPasses } from "../extract/passes.js";
import type { MemoryExtractionModelStage, MemoryExtractionStats, ProposedEntity } from "../extract/types.js";
import { defaultMemoryOntology } from "../ontology/default-ontology.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import { ingestMemoryDocument, type MemoryIngestOptions, type MemoryIngestStore } from "./pipeline.js";
import type { MemoryDocument, MemoryIngestReceipt } from "./types.js";

const DETERMINISTIC = ["ontology", "resolution", "surface"];
const WITH_MODEL = ["model", "ontology", "resolution", "surface"];
const DUPLICATE_TEXT = "The settlement network owns the ledger.";
const NEW_ENTITY_TEXT = "Escalate to vendor reconciliation policy owners.";
const UNTYPED_TEXT = "The nightly build broke after a change to packages/core/src/config.ts.";

function document(text = DUPLICATE_TEXT): MemoryDocument {
  return {
    id: "receipt-stages",
    text,
    format: "prose",
    binding: { scope: "workspace", workspaceId: "fixture" },
    provenance: { sourceUri: "fixture://receipt-stages", channel: "fixture", actor: "fixture" }
  };
}

function memoryStore(): MemoryIngestStore & { records: MemoryRecord[] } {
  const records: MemoryRecord[] = [];
  let sequence = 0;
  return {
    records,
    async put(record) {
      const saved: MemoryRecord = { ...record, id: `r${++sequence}`, createdAt: "t", updatedAt: "t" };
      records.push(saved);
      return saved;
    },
    async list() { return [...records]; },
    async delete(id) {
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) return false;
      records.splice(index, 1);
      return true;
    }
  };
}

function assertStages(receipt: MemoryIngestReceipt, ran: boolean, contributed: boolean): void {
  expect(receipt.stages).toEqual(ran ? WITH_MODEL : DETERMINISTIC);
  expect(receipt.contributingStages).toEqual(contributed ? WITH_MODEL : DETERMINISTIC);
}

function extraction(record: MemoryRecord) {
  return record.metadata?.extraction as unknown as {
    entities: { stage: string; typeId: string }[];
    relations: { stage: string }[];
    stats: MemoryExtractionStats;
  };
}

function proposalOptions(port: "legacy" | "candidates", propose: CandidatePass["propose"]): Pick<MemoryIngestOptions, "modelStage" | "passes"> {
  return port === "legacy"
    ? { modelStage: { id: "fixture", async propose(input) {
      return { entities: await propose({ ...input, known: input.known.map((entity) => entity.name) }), relations: [] };
    } } }
    : { passes: { candidates: { id: "fixture", propose } } };
}

const PROPOSALS: readonly {
  name: string;
  text: string;
  entities: readonly ProposedEntity[];
  contributed: boolean;
}[] = [
  { name: "duplicate-only", text: DUPLICATE_TEXT, entities: [{ name: "settlement network" }], contributed: false },
  { name: "empty", text: DUPLICATE_TEXT, entities: [], contributed: false },
  { name: "contributing", text: NEW_ENTITY_TEXT, entities: [{ name: "vendor reconciliation policy" }], contributed: true }
];

describe.each(["legacy", "candidates"] as const)("receipt stages through %s", (port) => {
  it.each(PROPOSALS)("distinguishes invocation from a $name proposal", async ({ text, entities, contributed }) => {
    const store = memoryStore();
    const propose = vi.fn<CandidatePass["propose"]>(async () => entities);
    const receipt = await ingestMemoryDocument(document(text), { store, ...proposalOptions(port, propose) });
    expect(receipt.chunkCount).toBe(1);
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    if (entities[0]?.name === "settlement network") {
      expect(propose.mock.calls[0]?.[0].known).toContain("settlement network");
      expect(extraction(store.records[0]!).stats.modelAcceptedEntities).toBe(0);
    }
    assertStages(receipt, true, contributed);
    expect(receipt.recordIds).toEqual(["r1"]);
    expect(store.records.map((record) => record.content)).toEqual([text]);
    expect(extraction(store.records[0]!).entities.some((entity) => entity.stage === "model")).toBe(contributed);
  });
});

describe("receipt invocation controls", () => {
  it("reports only deterministic stages when no callbacks are configured", async () => {
    const store = memoryStore();
    const receipt = await ingestMemoryDocument(document(), { store });
    assertStages(receipt, false, false);
    expect(extraction(store.records[0]!).stats.passFallbacks).toEqual([]);
    expect(receipt.recordIds).toEqual(["r1"]);
  });

  it("does not inspect or invoke a configured typing pass that the cascade skips", async () => {
    const store = memoryStore();
    const propose = vi.fn(async () => []);
    const readTyping = vi.fn(() => ({ id: "typing", propose }));
    const passes: MemoryExtractionPasses = { get typing() { return readTyping(); } };
    const ontology = {
      ...defaultMemoryOntology(),
      typeMention: () => ({ typeId: "policy", evidence: "pattern" as const, confidence: 0.9, matched: "fixture" })
    };
    const receipt = await ingestMemoryDocument(document(), { store, ontology, passes });
    const stats = extraction(store.records[0]!).stats;
    expect(stats.typedEntities).toBeGreaterThan(0);
    expect(stats.untypedEntities).toBe(0);
    expect(readTyping).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
    assertStages(receipt, false, false);
  });

  it.each(["typing", "relations"] as const)("counts an invoked empty %s pass", async (pass) => {
    const store = memoryStore();
    const propose = vi.fn(async () => []);
    const receipt = await ingestMemoryDocument(document(UNTYPED_TEXT), {
      store, passes: { [pass]: { id: "fixture", propose } }
    });
    expect(extraction(store.records[0]!).stats.untypedEntities).toBeGreaterThan(0);
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    expect(extraction(store.records[0]!).stats.passFallbacks).toEqual([]);
    assertStages(receipt, true, false);
  });

  it("keeps relation-only contribution separate from entity provenance", async () => {
    const store = memoryStore();
    const propose = vi.fn(async () => [
      { subject: "Vendor Ledger database", predicate: "requires", object: "Nightly ETL job" }
    ]);
    const receipt = await ingestMemoryDocument(document("The Nightly ETL job requires the Vendor Ledger database."), {
      store, passes: { relations: { id: "relations", propose } }
    });
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    expect(extraction(store.records[0]!).entities.some((entity) => entity.stage === "model")).toBe(false);
    expect(extraction(store.records[0]!).relations.some((relation) => relation.stage === "model")).toBe(true);
    assertStages(receipt, true, true);
  });

  it.each(["candidates", "typing", "relations"] as const)("counts a synchronously throwing %s callback before fallback", async (pass) => {
    const store = memoryStore();
    const propose = vi.fn((): Promise<never[]> => { throw new Error("fixture failure"); });
    const receipt = await ingestMemoryDocument(document(UNTYPED_TEXT), { store, passes: { [pass]: { id: "broken", propose } } });
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    expect(extraction(store.records[0]!).stats.passFallbacks).toEqual([pass]);
    assertStages(receipt, true, false);
    expect(store.records.map((record) => record.content)).toEqual([UNTYPED_TEXT]);
  });

  it("counts an asynchronously rejected candidate callback without changing deterministic output", async () => {
    const store = memoryStore();
    const baseline = memoryStore();
    const deterministic = await ingestMemoryDocument(document(), { store: baseline });
    const propose = vi.fn(async (): Promise<never[]> => { throw new Error("fixture rejection"); });
    const receipt = await ingestMemoryDocument(document(), { store, passes: { candidates: { id: "broken", propose } } });
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    assertStages(deterministic, false, false);
    assertStages(receipt, true, false);
    const actual = extraction(store.records[0]!);
    const expected = extraction(baseline.records[0]!);
    expect(actual.entities).toEqual(expected.entities);
    expect(actual.relations).toEqual(expected.relations);
    expect(actual.stats).toEqual({ ...expected.stats, passFallbacks: ["candidates"] });
    expect(receipt.recordIds).toEqual(deterministic.recordIds);
  });

  it("counts a callback returning malformed output, but preserves fallback", async () => {
    const store = memoryStore();
    const propose = vi.fn(async () => null as unknown as readonly ProposedEntity[]);
    const receipt = await ingestMemoryDocument(document(), { store, passes: { candidates: { id: "junk", propose } } });
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    expect(extraction(store.records[0]!).stats.passFallbacks).toEqual(["candidates"]);
    assertStages(receipt, true, false);
  });

  it.each(["id", "propose"] as const)("does not turn invalid %s configuration into an invocation", async (field) => {
    const store = memoryStore();
    const propose = vi.fn(async () => []);
    const candidates = field === "id"
      ? { id: "", propose }
      : { id: "invalid", propose: undefined } as unknown as CandidatePass;
    const receipt = await ingestMemoryDocument(document(), { store, passes: { candidates } });
    expect(propose).not.toHaveBeenCalled();
    expect(extraction(store.records[0]!).stats.passFallbacks).toEqual(["candidates"]);
    assertStages(receipt, false, false);
  });

  it("counts a factory-wrapped legacy failure that degrades to an empty proposal", async () => {
    const store = memoryStore();
    const complete = vi.fn(async (): Promise<string> => { throw new Error("fixture failure"); });
    const receipt = await ingestMemoryDocument(document(), {
      store, modelStage: createModelExtractionStage({ id: "factory", complete })
    });
    expect(complete).toHaveBeenCalledTimes(receipt.chunkCount);
    assertStages(receipt, true, false);
    expect(store.records).toHaveLength(receipt.chunkCount);
  });

  it("does not swallow a raw legacy callback rejection or write partial records", async () => {
    const store = memoryStore();
    const failure = new Error("legacy failure");
    const propose = vi.fn(async (): Promise<never> => { throw failure; });
    await expect(ingestMemoryDocument(document(), { store, modelStage: { id: "legacy", propose } })).rejects.toBe(failure);
    expect(propose).toHaveBeenCalledTimes(1);
    expect(store.records).toEqual([]);
    // No successful receipt exists on this path; neither array is fabricated.
  });
});

describe("receipt adapters preserve callback and output contracts", () => {
  it("preserves a frozen class-based candidate callback's original receiver", async () => {
    const receivers: unknown[] = [];
    class Pass implements CandidatePass {
      readonly id = "class-pass";
      readonly entities = [{ name: "vendor reconciliation policy" }];
      async propose() { receivers.push(this); return this.entities; }
    }
    const candidates = Object.freeze(new Pass());
    const store = memoryStore();
    const receipt = await ingestMemoryDocument(document(NEW_ENTITY_TEXT), { store, passes: Object.freeze({ candidates }) });
    expect(receivers).toEqual([candidates]);
    expect(extraction(store.records[0]!).stats.passFallbacks).toEqual([]);
    assertStages(receipt, true, true);
  });

  it("preserves a frozen class-based legacy callback's original receiver", async () => {
    const receivers: unknown[] = [];
    class Stage implements MemoryExtractionModelStage {
      readonly id = "class-stage";
      readonly entities = [{ name: "vendor reconciliation policy" }];
      async propose() { receivers.push(this); return { entities: this.entities, relations: [] }; }
    }
    const modelStage = Object.freeze(new Stage());
    const store = memoryStore();
    const receipt = await ingestMemoryDocument(document(NEW_ENTITY_TEXT), { store, modelStage });
    expect(receivers).toEqual([modelStage]);
    assertStages(receipt, true, true);
  });

  it("unions actual calls across chunks and does not leak state to another ingest", async () => {
    const store = memoryStore();
    const propose = vi.fn<CandidatePass["propose"]>(async ({ text }) => text.includes("vendor reconciliation policy")
      ? [{ name: "vendor reconciliation policy" }]
      : []);
    const text = `${DUPLICATE_TEXT}\n\n${NEW_ENTITY_TEXT}`;
    const receipt = await ingestMemoryDocument(document(text), {
      store, passes: { candidates: { id: "fixture", propose } },
      chunking: { targetTokens: 12, maxTokens: 30, overlapTokens: 0 }
    });
    expect(receipt.chunkCount).toBe(2);
    expect(propose).toHaveBeenCalledTimes(receipt.chunkCount);
    expect(propose.mock.calls.map(([input]) => input.text)).toEqual(store.records.map((record) => record.content));
    expect(receipt.recordIds).toEqual(["r1", "r2"]);
    assertStages(receipt, true, true);
    const next = await ingestMemoryDocument(document(), { store });
    assertStages(next, false, false);
    expect(next.recordIds).toEqual(["r3"]);
    expect(store.records.map((record) => record.id)).toEqual(["r3"]);
  });

  it("does not change the cascade's stored extraction output or deterministic identity/order", async () => {
    const store = memoryStore();
    const modelStage: MemoryExtractionModelStage = {
      id: "fixture",
      async propose() { return { entities: [{ name: "vendor reconciliation policy" }], relations: [] }; }
    };
    const direct = await extractMemoryCascade(NEW_ENTITY_TEXT, { modelStage, tags: [] });
    const receipt = await ingestMemoryDocument(document(NEW_ENTITY_TEXT), { store, modelStage });
    assertStages(receipt, true, true);
    expect(store.records).toHaveLength(1);
    const record = store.records[0]!;
    expect(receipt.recordIds).toEqual([record.id]);
    expect(record.id).toBe("r1");
    expect(record.content).toBe(NEW_ENTITY_TEXT);
    expect(record.scope).toBe("workspace");
    expect(record.workspaceId).toBe("fixture");
    expect(record.metadata?.entities).toEqual(direct.entities.map((entity) => entity.normalizedName));
    expect(record.metadata?.extraction).toEqual({
      ontologyId: direct.ontologyId,
      ontologyVersion: direct.ontologyVersion,
      entities: direct.entities.filter((entity) => entity.typeId !== undefined).map((entity) => ({
        id: entity.id, name: entity.name, typeId: entity.typeId ?? null, evidence: entity.typeEvidence ?? null,
        stage: entity.stage, confidence: entity.confidence, aliases: [...entity.aliases]
      })),
      relations: direct.relations.map((relation) => ({
        subjectId: relation.subjectId, predicate: relation.predicate, objectId: relation.objectId,
        stage: relation.stage, confidence: relation.confidence,
        ...(relation.claimedPredicate !== undefined ? { claimedPredicate: relation.claimedPredicate } : {}),
        ...(relation.demotedReason !== undefined ? { demotedReason: relation.demotedReason } : {})
      })),
      stats: direct.stats
    });
    const ingest = record.metadata?.ingest as JsonObject;
    expect(ingest.chunkId).toBe("receipt-stages#0");
    expect(ingest.chunkIndex).toBe(0);
  });
});
