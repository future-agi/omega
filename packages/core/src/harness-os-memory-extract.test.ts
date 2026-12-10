import { describe, expect, it } from "vitest";
import {
  DEFAULT_JACCARD_THRESHOLD,
  STAGE_BASE_CONFIDENCE,
  acronymOf,
  buildExtractionPrompt,
  createModelExtractionStage,
  extractMemoryCascade,
  isFuzzyEligible,
  lshBands,
  minhashSignature,
  nameEntropyBits,
  parseExtractionProposal,
  resolveAliases,
  shingleJaccard,
  shingles,
  type MemoryExtractionModelStage
} from "./harness-os-memory-extract.js";
import { compileMemoryOntology, defaultMemoryOntology } from "./harness-os-memory-ontology.js";

/**
 * The staged extraction cascade.
 *
 * The tests are grouped by the property each stage exists to provide, and every governance test
 * asserts the COMPLEMENT of a capability: what the model stage may NOT do, what a resolver may NOT
 * merge, what a non-conforming claim may NOT assert.
 */

describe("S3 — deterministic entity resolution", () => {
  it("computes character shingles and exact Jaccard", () => {
    expect([...shingles("abcd")].sort()).toEqual(["abc", "bcd"]);
    expect(shingleJaccard(shingles("payment ledger"), shingles("payment ledger"))).toBe(1);
    expect(shingleJaccard(shingles("payment ledger"), shingles("zzzzzzzz"))).toBe(0);
  });

  it("gates fuzzy matching on length AND entropy — the false-merge guard", () => {
    expect(nameEntropyBits("aaaaaa")).toBe(0);
    expect(isFuzzyEligible("aaaaaa")).toBe(false); // long enough, no information
    expect(isFuzzyEligible("api")).toBe(false); // high entropy, too short
    expect(isFuzzyEligible("vega cluster")).toBe(true);
  });

  it("merges an acronym into its expansion", () => {
    const merges = resolveAliases([
      { id: "ent:proper:acme payments group", normalizedName: "acme payments group" },
      { id: "ent:proper:apg", normalizedName: "apg" }
    ]);
    expect(merges).toHaveLength(1);
    expect(merges[0]?.method).toBe("acronym");
    expect(merges[0]?.canonicalName).toBe("acme payments group");
    expect(merges[0]?.aliasName).toBe("apg");
  });

  it("merges a near-identical name through MinHash/LSH above the threshold", () => {
    const merges = resolveAliases([
      { id: "a", normalizedName: "quarterly reconciliation policy" },
      { id: "b", normalizedName: "quarterly reconciliation policy." }
    ]);
    expect(merges).toHaveLength(1);
    expect(merges[0]?.method).toBe("shingle");
    expect(merges[0]?.similarity).toBeGreaterThanOrEqual(DEFAULT_JACCARD_THRESHOLD);
  });

  it("REFUSES to merge two low-information names that shingle-overlap heavily", () => {
    // `api-v1` and `api-v2` share most of their trigrams. A resolver without the entropy/length gate
    // merges them and collapses two unrelated subgraphs, permanently. This is the guard.
    const merges = resolveAliases([
      { id: "a", normalizedName: "apiv1" },
      { id: "b", normalizedName: "apiv2" }
    ]);
    expect(merges).toHaveLength(0);
  });

  it("REFUSES to merge two genuinely different long names", () => {
    const merges = resolveAliases([
      { id: "a", normalizedName: "vendor reconciliation policy" },
      { id: "b", normalizedName: "incident escalation runbook" }
    ]);
    expect(merges).toHaveLength(0);
  });

  it("is order-independent: shuffling the input produces the same merges", () => {
    const names = [
      { id: "ent:proper:acme payments group", normalizedName: "acme payments group" },
      { id: "ent:proper:apg", normalizedName: "apg" },
      { id: "ent:proper:vendor reconciliation policy", normalizedName: "vendor reconciliation policy" },
      { id: "ent:proper:vendor reconciliation policy v2", normalizedName: "vendor reconciliation policy v2" }
    ];
    const forward = resolveAliases(names);
    const reversed = resolveAliases([...names].reverse());
    expect(reversed.map((merge) => `${merge.canonicalId}<-${merge.aliasId}`).sort()).toEqual(
      forward.map((merge) => `${merge.canonicalId}<-${merge.aliasId}`).sort()
    );
  });

  it("LSH only changes which pairs are compared, never the verdict for a compared pair", () => {
    const left = shingles("quarterly reconciliation policy");
    const right = shingles("quarterly reconciliation policies");
    const bandsLeft = lshBands(minhashSignature(left));
    const bandsRight = lshBands(minhashSignature(right));
    // They collide in at least one band (so they WILL be compared) ...
    expect(bandsLeft.some((band) => bandsRight.includes(band))).toBe(true);
    // ... and the verdict is decided by the exact Jaccard, not by the collision.
    expect(shingleJaccard(left, right)).toBeGreaterThan(0.8);
  });

  it("acronymOf returns undefined for a single word", () => {
    expect(acronymOf("payments")).toBeUndefined();
    expect(acronymOf("acme payments group")).toBe("apg");
  });
});

describe("S1+S2 — surface extraction with ontology typing and conformance", () => {
  it("types entities from the default ontology and records the evidence", async () => {
    const result = await extractMemoryCascade(
      "The Billing Service was drained during the incident. Our escalation policy requires a second approver."
    );
    const typed = result.entities.filter((entity) => entity.typeId !== undefined);
    expect(typed.length).toBeGreaterThan(0);
    const system = result.entities.find((entity) => entity.normalizedName.includes("billing service"));
    expect(system?.typeId).toBe("system");
    expect(system?.typeEvidence).toBe("pattern");
    expect(result.ontologyId).toBe(defaultMemoryOntology().id);
  });

  it("DEMOTES a non-conforming typed claim to co_occurs_with, keeping the claim and the reason", async () => {
    // A tiny ontology where `owns` requires an actor subject. The text asserts it of a document.
    const ontology = compileMemoryOntology({
      id: "t",
      version: "1",
      entityTypes: [
        { id: "actor", label: "A", description: "an actor", patterns: ["^acme"] },
        { id: "paper", label: "P", description: "a document", patterns: ["invoice"] }
      ],
      relationTypes: [
        { id: "owns", label: "o", description: "custody", domain: ["actor"], range: ["*"] },
        { id: "co_occurs_with", label: "c", description: "fallback", domain: ["*"], range: ["*"] }
      ]
    });
    const result = await extractMemoryCascade("Invoice Ledger has Acme Holdings", { ontology });
    const demoted = result.relations.find((relation) => relation.claimedPredicate !== undefined);
    expect(demoted).toBeDefined();
    expect(demoted?.predicate).toBe("co_occurs_with");
    expect(demoted?.claimedPredicate).toBe("owns");
    expect(demoted?.demotedReason).toMatch(/outside the domain/i);
    expect(result.stats.relationsDemoted).toBeGreaterThan(0);
  });

  it("DROPS and counts a refused claim when the ontology does not declare co_occurs_with", async () => {
    const ontology = compileMemoryOntology({
      id: "t-no-fallback",
      version: "1",
      entityTypes: [
        { id: "actor", label: "A", description: "an actor", patterns: ["^acme"] },
        { id: "paper", label: "P", description: "a document", patterns: ["invoice"] }
      ],
      relationTypes: [{ id: "owns", label: "o", description: "custody", domain: ["actor"], range: ["*"] }]
    });
    const result = await extractMemoryCascade("Invoice Ledger has Acme Holdings", { ontology });
    expect(result.relations.filter((relation) => relation.predicate === "co_occurs_with")).toEqual([]);
    expect(result.relations.every((relation) => ontology.admitsRelation(
      result.entities.find((entity) => entity.id === relation.subjectId)?.typeId,
      relation.predicate,
      result.entities.find((entity) => entity.id === relation.objectId)?.typeId
    ).ok || relation.conformance === "unverified")).toBe(true);
    expect(result.stats.relationsDropped).toBeGreaterThan(0);
  });

  it("is pure with the model stage off: the same text extracts identically", async () => {
    const text = "Vega Cluster runs the nightly ETL job which feeds the pricing model.";
    const first = await extractMemoryCascade(text);
    const second = await extractMemoryCascade(text);
    expect(second).toEqual(first);
  });

  it("reports per-stage statistics that account for every rejection", async () => {
    const result = await extractMemoryCascade("Acme Holdings owns the Billing Service.");
    expect(result.stats.surfaceEntities).toBeGreaterThan(0);
    expect(result.stats.typedEntities + result.stats.untypedEntities).toBe(result.entities.length);
    expect(result.stats.modelProposedEntities).toBe(0);
  });
});

describe("S4 — the model stage proposes; deterministic code disposes", () => {
  function stage(payload: string): MemoryExtractionModelStage {
    return createModelExtractionStage({ id: "test-model", complete: async () => payload });
  }

  it("admits a GROUNDED proposal the deterministic stages missed", async () => {
    const text = "Ravi Menon approved the disbursement after the second review.";
    const withoutModel = await extractMemoryCascade(text);
    const withModel = await extractMemoryCascade(text, {
      modelStage: stage(JSON.stringify({ entities: [{ name: "Ravi Menon", typeId: "person" }], relations: [] }))
    });
    expect(withModel.stats.modelAcceptedEntities + withModel.stats.modelProposedEntities).toBeGreaterThan(0);
    const person = withModel.entities.find((entity) => entity.normalizedName === "ravi menon");
    expect(person).toBeDefined();
    expect(person?.typeId).toBe("person");
    expect(withModel.entities.length).toBeGreaterThanOrEqual(withoutModel.entities.length);
  });

  it("REFUSES an ungrounded proposal — a name that is not in the source text", async () => {
    const result = await extractMemoryCascade("The disbursement was approved.", {
      modelStage: stage(
        JSON.stringify({ entities: [{ name: "Wolfgang Fabrications Ltd", typeId: "organization" }], relations: [] })
      )
    });
    expect(result.stats.modelProposedEntities).toBe(1);
    expect(result.stats.modelRejectedUngrounded).toBe(1);
    expect(result.entities.some((entity) => entity.normalizedName.includes("wolfgang"))).toBe(false);
  });

  it("caps model confidence at the stage ceiling regardless of what the model claims", async () => {
    const result = await extractMemoryCascade("Ravi Menon approved it.", {
      modelStage: stage(JSON.stringify({ entities: [{ name: "Ravi Menon", confidence: 0.999 }], relations: [] }))
    });
    for (const entity of result.entities.filter((candidate) => candidate.stage === "model")) {
      expect(entity.confidence).toBeLessThanOrEqual(STAGE_BASE_CONFIDENCE.model);
    }
  });

  it("REFUSES to let a model relation create entities through the relation door", async () => {
    const result = await extractMemoryCascade("The disbursement was approved.", {
      modelStage: stage(
        JSON.stringify({
          entities: [],
          relations: [{ subject: "Phantom Corp", predicate: "owns", object: "Ghost Asset" }]
        })
      )
    });
    expect(result.relations.some((relation) => relation.stage === "model")).toBe(false);
  });

  it("degrades to the deterministic result when the model throws", async () => {
    const text = "Acme Holdings owns the Billing Service.";
    const deterministic = await extractMemoryCascade(text);
    const failing = await extractMemoryCascade(text, {
      modelStage: createModelExtractionStage({
        id: "broken",
        complete: async () => {
          throw new Error("upstream 500");
        }
      })
    });
    expect(failing.entities.map((entity) => entity.id)).toEqual(deterministic.entities.map((entity) => entity.id));
  });

  it("discards a proposal naming a type the ontology does not declare", async () => {
    const result = await extractMemoryCascade("Ravi Menon approved it.", {
      modelStage: stage(JSON.stringify({ entities: [{ name: "Ravi Menon", typeId: "wizard" }], relations: [] }))
    });
    const person = result.entities.find((entity) => entity.normalizedName === "ravi menon");
    expect(person?.typeId).not.toBe("wizard");
  });

  it("a model may not RE-TYPE an entity the deterministic stages already typed with evidence", async () => {
    const text = "The Escalation Policy requires a second approver.";
    const baseline = await extractMemoryCascade(text);
    const policy = baseline.entities.find((entity) => entity.typeId === "policy");
    expect(policy).toBeDefined();
    const attacked = await extractMemoryCascade(text, {
      modelStage: stage(
        JSON.stringify({ entities: [{ name: policy?.name ?? "escalation policy", typeId: "money" }], relations: [] })
      )
    });
    expect(attacked.entities.find((entity) => entity.normalizedName === policy?.normalizedName)?.typeId).toBe("policy");
  });

  it("types an entity from the single-shot stage's typeId, through the same ontology gate as the typing pass (W-026)", async () => {
    // The single-shot prompt asks for a typeId per entity; before the fix the cascade admitted the name
    // and dropped the type, so a person the deterministic typer could not type stayed untyped.
    const text = "Priya Nair restored the backup.";
    const find = (result: Awaited<ReturnType<typeof extractMemoryCascade>>) =>
      result.entities.find((entity) => entity.normalizedName === "priya nair");
    expect(find(await extractMemoryCascade(text))?.typeId).toBeUndefined();

    const typed = await extractMemoryCascade(text, {
      modelStage: stage(JSON.stringify({ entities: [{ name: "Priya Nair", typeId: "person" }], relations: [] }))
    });
    const priya = find(typed);
    expect(priya).toMatchObject({ typeId: "person", typeEvidence: "none" });
    expect(priya?.confidence).toBeLessThanOrEqual(STAGE_BASE_CONFIDENCE.model);

    // A typeId the ontology does not declare is still refused.
    const refused = await extractMemoryCascade(text, {
      modelStage: stage(JSON.stringify({ entities: [{ name: "Priya Nair", typeId: "wizard" }], relations: [] }))
    });
    expect(find(refused)).toBeDefined();
    expect(find(refused)?.typeId).toBeUndefined();
  });
});

describe("model-stage parsing — untrusted text in, structured proposal out", () => {
  it("parses a fenced JSON object with a prose preamble", () => {
    const parsed = parseExtractionProposal(
      'Here is what I found:\n```json\n{"entities":[{"name":"Acme"}],"relations":[]}\n```'
    );
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.entities[0]?.name).toBe("Acme");
  });

  it("drops malformed members individually instead of failing the whole proposal", () => {
    const parsed = parseExtractionProposal(
      JSON.stringify({
        entities: [{ name: "Acme" }, { name: 42 }, { nope: true }, { name: "x" }],
        relations: [{ subject: "Acme", predicate: "owns", object: "Thing" }, { subject: "Acme" }]
      })
    );
    expect(parsed.entities.map((entity) => entity.name)).toEqual(["Acme"]);
    expect(parsed.relations).toHaveLength(1);
  });

  it("returns an empty proposal for unparseable output rather than throwing into the ingest path", () => {
    expect(parseExtractionProposal("I could not do that.")).toEqual({ entities: [], relations: [] });
    expect(parseExtractionProposal("{ broken")).toEqual({ entities: [], relations: [] });
  });

  it("does not unbalance on a brace inside a string literal", () => {
    const parsed = parseExtractionProposal('{"entities":[{"name":"a { b"}],"relations":[]}');
    expect(parsed.entities[0]?.name).toBe("a { b");
  });

  it("renders the ontology's real types and constraints into the prompt", () => {
    const prompt = buildExtractionPrompt({ text: "hello", ontology: defaultMemoryOntology(), known: ["hello"] });
    expect(prompt).toContain("policy:");
    expect(prompt).toContain("subject must be one of [person, organization]");
    expect(prompt).toContain("MUST appear VERBATIM");
    expect(prompt).toContain("ALREADY FOUND");
  });
});

describe("where the deterministic mechanism now reaches — and the limit that is left", () => {
  /**
   * This block used to assert the OPPOSITE of its first test: that a lowercase multiword entity was
   * invisible to every deterministic stage, and that only a model could recover it. That was true of
   * an orthography-only extractor and it is no longer true of this one — the determiner-anchored
   * candidate pass reads `the vendor reconciliation policy` without a model, an API key or a network.
   *
   * The assertion was not weakened, it was INVERTED, because the fact it described stopped being a
   * fact. What replaces it is the limit that genuinely remains, so the block still does its real job:
   * stating precisely what the free path cannot do, and therefore what a model is actually worth.
   */
  it("reads a determiner-anchored lowercase phrase with NO model, and types it", async () => {
    const result = await extractMemoryCascade("the vendor reconciliation policy requires a second approver");
    const policy = result.entities.find((entity) => entity.normalizedName === "vendor reconciliation policy");
    expect(policy).toBeDefined();
    expect(policy?.stage).toBe("surface");
    expect(policy?.typeId).toBe("policy");
    expect(result.stats.passFallbacks).toEqual([]);
  });

  it("THE LIMIT: a lowercase phrase with no determiner in front of it is still invisible", async () => {
    // English marks a noun phrase with a determiner, and the candidate pass anchors on exactly that.
    // A phrase introduced by a preposition alone has no closed-class bracket to anchor on, and
    // recognising it needs open-class knowledge the deterministic path refuses to acquire.
    const result = await extractMemoryCascade("Escalate to vendor reconciliation policy owners.");
    expect(result.entities.map((entity) => entity.normalizedName)).not.toContain("vendor reconciliation policy");
  });

  it("a model closes exactly THAT gap, and only for text that is really there", async () => {
    const text = "Escalate to vendor reconciliation policy owners.";
    const result = await extractMemoryCascade(text, {
      modelStage: createModelExtractionStage({
        id: "fixture-model",
        complete: async () =>
          JSON.stringify({
            entities: [
              { name: "vendor reconciliation policy", typeId: "policy" },
              // Not in the text. Must never reach the store, no matter how confident the model is.
              { name: "Northbay Freight", typeId: "organization" }
            ],
            relations: []
          })
      })
    });
    const policy = result.entities.find((entity) => entity.normalizedName === "vendor reconciliation policy");
    expect(policy?.typeId).toBe("policy");
    expect(policy?.stage).toBe("model");
    // ... and it is still marked as model-derived, at model confidence, forever.
    expect(policy?.confidence).toBe(STAGE_BASE_CONFIDENCE.model);
    expect(result.entities.map((entity) => entity.normalizedName)).not.toContain("northbay freight");
    expect(result.stats.modelRejectedUngrounded).toBe(1);
  });
});
