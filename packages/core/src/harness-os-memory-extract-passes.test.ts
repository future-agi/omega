import { describe, expect, it } from "vitest";
import {
  CONNECTIVE_VERB_TOKENS,
  canonicalDirection,
  createModelCascadePasses,
  extractMemoryCascade,
  extractNounPhraseCandidates,
  extractSurfaceRelations,
  normalizeForLookup,
  parseCandidates,
  parseRelations,
  parseTypes,
  resolveAliases,
  runPass,
  type MemoryExtractPassId
} from "./harness-os-memory-extract.js";
import { extractMemoryGraph, normalizeEntityName } from "./harness-os-memory-graph.js";
import { defaultMemoryOntology } from "./harness-os-memory-ontology.js";

/**
 * THE EXTRACTION LANE — the three passes, their deterministic mechanisms, and the fallback law.
 *
 * Grouped by the property each piece exists to provide. Every governance test asserts the COMPLEMENT
 * of a capability: what a model pass may NOT do, what the resolver may NOT merge, what a claim may
 * NOT assert, and what a broken model may NOT cost.
 */

describe("the candidate pass — determiner-anchored common-noun phrases", () => {
  it("recovers a lowercase phrase that orthography cannot see", () => {
    const found = extractNounPhraseCandidates("The billing service settles every night.").map((c) => c.name);
    expect(found).toContain("billing service");
  });

  /**
   * THE REGRESSION GUARD for the prefix-suppression law, and the reason `-s` is a DOUBT and not a rule.
   *
   * The sentence above ends its run on `settles`, a finite verb this module cannot distinguish from a
   * plural noun head. The first cut of the 2026-07-28 change suppressed the shorter gram on every
   * complete run, so the only candidate became `billing service settles` and the real entity
   * `billing service` was DELETED — a recall regression wearing a precision change's label, caught by
   * the assertion above. An unresolved `-s` tail therefore keeps the old law in full.
   */
  it("keeps every gram when the tail is an unresolved `-s`, because a plural noun looks the same", () => {
    const found = extractNounPhraseCandidates("The billing service settles every night.").map((c) => c.name);
    expect(found).toContain("billing service");
    expect(found).toContain("billing service settles");
  });

  it("a plural NOUN head is never trimmed away, and a two-token phrase survives whole", () => {
    const found = extractNounPhraseCandidates("The release notes were filed.").map((c) => c.name);
    expect(found).toContain("release notes");
  });

  /**
   * The head-anchored-gram law, RESTATED 2026-07-28 — it is now conditional on the phrase's right edge,
   * and both halves are asserted here so neither can be dropped in the other's name.
   *
   * It used to emit every gram unconditionally. Measured cost on `omega-mem-extraction-v1`: four of our
   * twelve false-positive entities and two of our four false-positive relations were the shorter prefix
   * of a phrase that had visibly ENDED, which is what lost the entity axis to cognee's default
   * `cognify` (0.8219 against 0.8696). Suppressing the prefix where the edge is evidenced took entity
   * F1 to 0.9375 and relation F1 from 0.7619 to 0.8889 on the same gold, with recall unmoved at 0.9677.
   */
  it("emits ONLY the maximal gram when the phrase's right edge is evidenced", () => {
    const found = extractNounPhraseCandidates("The vendor onboarding checklist is filed.").map((c) => c.name);
    expect(found).toContain("vendor onboarding checklist");
    expect(found).not.toContain("vendor onboarding");
  });

  it("still emits EVERY head-anchored gram when the right edge is unknown, so the bridge holds", () => {
    // The run hits MAX_CANDIDATE_TOKENS with a content token still ahead, so the phrase may be longer
    // than anything this module may emit. This is the case the robustness argument was always about:
    // two differently-continued writings of the same phrase must still share a candidate.
    const found = extractNounPhraseCandidates("The vendor onboarding checklist item was filed.").map((c) => c.name);
    expect(found).toContain("vendor onboarding");
    expect(found).toContain("vendor onboarding checklist");
  });

  it("trims a trailing regular past inflection, which a completed noun phrase cannot end with", () => {
    const found = extractNounPhraseCandidates("Meridian Bank uses the settlement network operated by others.").map((c) => c.name);
    expect(found).toContain("settlement network");
    expect(found).not.toContain("settlement network operated");
  });

  it("does NOT trim a short root-final `-ed` noun, which would cost a real entity", () => {
    // `feed` is four characters: stripping `-ed` would leave a two-character stem, which is why the
    // rule is a length bound and not a verb list. The phrase must survive whole.
    const found = extractNounPhraseCandidates("The activity feed is filed.").map((c) => c.name);
    expect(found).toContain("activity feed");
  });

  it("stops at a connective verb, so `the billing service depends` never becomes a thing", () => {
    const found = extractNounPhraseCandidates("The billing service depends on the payment gateway.").map((c) => c.name);
    expect(found).toContain("billing service");
    expect(found).not.toContain("billing service depends");
  });

  it("does NOT stop at a word that is also a common noun, which would cost a real entity", () => {
    // `run` is in the connective table's predicate patterns as a verb. It is also an ordinary noun,
    // and treating it as a verb here deleted the gold entity `settlement run` when this was first
    // written. The exclusion is the fix; this test is the reason it may not be undone.
    expect(CONNECTIVE_VERB_TOKENS.has("run")).toBe(false);
    expect(CONNECTIVE_VERB_TOKENS.has("depends")).toBe(true);
    const found = extractNounPhraseCandidates("Charge it on every settlement run.").map((c) => c.name);
    expect(found).toContain("settlement run");
  });

  it("does not cross punctuation, so a clause boundary never fuses two phrases", () => {
    const found = extractNounPhraseCandidates("The report. Payment was approved.").map((c) => c.name);
    expect(found).not.toContain("report payment");
  });

  it("is pure: the same text yields the same candidates, in document order", () => {
    const text = "The audit committee approved the revised disclosure schedule.";
    const once = extractNounPhraseCandidates(text);
    const twice = extractNounPhraseCandidates(text);
    expect(twice).toEqual(once);
    expect([...once].map((c) => c.at)).toEqual([...once].map((c) => c.at).sort((a, b) => a - b));
  });
});

describe("the relation pass — a clause window, not adjacency", () => {
  it("types a relation across an intervening modifier", () => {
    const extraction = extractMemoryGraph("Meridian Bank uses the settlement network for payouts.");
    expect(extraction.relations).toContainEqual({
      subject: "meridian bank",
      predicate: "uses",
      object: "settlement network"
    });
  });

  it("NEGATIVE: never claims anything across a sentence boundary", () => {
    const extraction = extractMemoryGraph("The export pipeline failed. The invoice reconciliation continued.");
    expect(extraction.relations.filter((relation) => relation.predicate !== "co_occurs_with")).toEqual([]);
  });

  it("NEGATIVE: never reaches over a third mention that sits entirely in the gap", () => {
    // `Acme Holdings owns the Riverton Warehouse and leases it to Northbay Freight` must not also
    // assert that Acme owns Northbay. One sentence may not become a clique.
    const extraction = extractMemoryGraph(
      "Acme Holdings owns the Riverton Warehouse and leases it to Northbay Freight."
    );
    const claimed = extraction.relations.map((relation) => `${relation.subject}|${relation.predicate}|${relation.object}`);
    expect(claimed).toContain("acme holdings|owns|riverton warehouse");
    expect(claimed).not.toContain("acme holdings|owns|northbay freight");
  });

  it("NEGATIVE: an overlapping span is a second reading, not a relation endpoint", () => {
    const pairs = extractSurfaceRelations("nightly ETL job", [
      { at: 0, end: 15 },
      { at: 0, end: 11 }
    ]);
    expect(pairs).toEqual([]);
  });
});

describe("resolution — which side of a merge survives", () => {
  it("keeps the EXPANSION for an acronym and the CONTAINED name for containment", () => {
    expect(canonicalDirection("acronym")).toBe("longer");
    expect(canonicalDirection("shingle")).toBe("longer");
    expect(canonicalDirection("containment")).toBe("shorter");
  });

  it("merges genuine containment onto the shorter, shared name", () => {
    const merges = resolveAliases([
      { id: "a", normalizedName: "vega cluster" },
      { id: "b", normalizedName: "the vega cluster production" }
    ]);
    expect(merges).toHaveLength(1);
    expect(merges[0]?.method).toBe("containment");
    expect(merges[0]?.canonicalName).toBe("vega cluster");
  });

  it("NEGATIVE: refuses to merge a token-PREFIX pair, because it has no evidence which reading is right", () => {
    // `billing service` / `billing service depends` and `vendor onboarding` / `vendor onboarding
    // checklist` are structurally identical, and the right answer is opposite in the two cases. A
    // resolver that merges them destroys one of the two bridges roughly half the time.
    expect(
      resolveAliases([
        { id: "a", normalizedName: "vendor onboarding" },
        { id: "b", normalizedName: "vendor onboarding checklist" }
      ])
    ).toEqual([]);
  });
});

describe("identity folding", () => {
  it("folds a sentence-final path to the same id as the same path mid-sentence", () => {
    expect(normalizeEntityName("packages/core/src/config.ts.")).toBe("packages/core/src/config.ts");
    expect(normalizeEntityName("packages/core/src/config.ts")).toBe("packages/core/src/config.ts");
  });

  it("the cascade's fold agrees with the graph's fold, which is what keeps model names landing on real ids", () => {
    for (const value of ["The Vega Cluster", "packages/core/src/x.ts.", "ACME  Payments ", "risk-department:v2"]) {
      expect(normalizeForLookup(value)).toBe(normalizeEntityName(value));
    }
  });

  it("NEGATIVE: a grammatically capitalized determiner never becomes an entity", () => {
    const names = extractMemoryGraph("Their staging environment is a copy of the production environment.").entities.map(
      (entity) => entity.normalizedName
    );
    expect(names).not.toContain("their");
    expect(names).toContain("staging environment");
  });
});

describe("conformance — refused, unverified, and the difference between them", () => {
  it("keeps a claim the schema cannot judge, and marks it unverified rather than demoting it", async () => {
    const result = await extractMemoryCascade("Acme Holdings owns the Riverton Warehouse.");
    const owns = result.relations.find((relation) => relation.predicate === "owns");
    expect(owns).toBeDefined();
    expect(owns?.conformance).toBe("unverified");
    expect(owns?.demotedReason).toMatch(/untyped/);
    expect(result.stats.relationsUnverified).toBeGreaterThan(0);
  });

  it("an unverified claim is capped below a verified one, because the schema never confirmed it", async () => {
    const result = await extractMemoryCascade("Acme Holdings owns the Riverton Warehouse.");
    const owns = result.relations.find((relation) => relation.predicate === "owns");
    expect(owns?.confidence).toBeLessThanOrEqual(0.8);
  });

  it("NEGATIVE: a POSITIVE domain violation still demotes to co_occurs_with, with the claim retained", () => {
    const ontology = defaultMemoryOntology();
    const verdict = ontology.admitsRelation("document", "owns", "organization");
    expect(verdict.ok).toBe(false);
    expect(verdict.unverified).toBeUndefined();
    expect(verdict.violation).toBe("domain");
  });

  it("NEGATIVE: an undeclared predicate is refused outright, never softened to unverified", () => {
    const verdict = defaultMemoryOntology().admitsRelation(undefined, "obliterates", undefined);
    expect(verdict.ok).toBe(false);
    expect(verdict.unverified).toBeUndefined();
    expect(verdict.violation).toBe("unknown_relation");
  });
});

describe("the three passes and the fallback law", () => {
  const ontology = defaultMemoryOntology();
  const text = "Escalate to vendor reconciliation policy owners.";

  it("an absent pass is not a fallback — it is the shipped default", async () => {
    const fallbacks: MemoryExtractPassId[] = [];
    const outcome = await runPass("typing", undefined, {}, (id) => fallbacks.push(id));
    expect(outcome).toEqual({ value: [], fellBack: false });
    expect(fallbacks).toEqual([]);
  });

  it("a THROWING pass costs enrichment and never the memory, and is counted", async () => {
    const fallbacks: MemoryExtractPassId[] = [];
    const outcome = await runPass(
      "candidates",
      {
        id: "broken",
        propose: async () => {
          throw new Error("model is down");
        }
      },
      {},
      (id) => fallbacks.push(id)
    );
    expect(outcome).toEqual({ value: [], fellBack: true });
    expect(fallbacks).toEqual(["candidates"]);
  });

  it("a pass returning a non-array is treated as failing, not as an empty success", async () => {
    const fallbacks: MemoryExtractPassId[] = [];
    const outcome = await runPass(
      "relations",
      { id: "weird", propose: async () => "not an array" as unknown as readonly never[] },
      {},
      (id) => fallbacks.push(id)
    );
    expect(outcome.fellBack).toBe(true);
    expect(fallbacks).toEqual(["relations"]);
  });

  it("THE LAW: three broken passes give EXACTLY the deterministic result, byte for byte", async () => {
    const broken = {
      id: "broken",
      propose: async (): Promise<never> => {
        throw new Error("down");
      }
    };
    // A text that leaves at least one entity untyped, so all three passes actually run and all three
    // actually fail. A text the deterministic typer fully types would skip the typing pass and the
    // assertion below would be quietly weaker than it looks.
    const untypedText = "The nightly build broke after a change to packages/core/src/config.ts.";
    const deterministic = await extractMemoryCascade(untypedText);
    expect(deterministic.stats.untypedEntities).toBeGreaterThan(0);
    const withBrokenModel = await extractMemoryCascade(untypedText, {
      passes: { candidates: broken, typing: broken, relations: broken }
    });
    expect(withBrokenModel.entities).toEqual(deterministic.entities);
    expect(withBrokenModel.relations).toEqual(deterministic.relations);
    // ... and the operator can SEE that it ran cheaper than it was configured to.
    expect(withBrokenModel.stats.passFallbacks).toEqual(["candidates", "typing", "relations"]);
    expect(deterministic.stats.passFallbacks).toEqual([]);
  });

  it("the candidate pass adds a grounded name and the typing pass types it", async () => {
    const passes = createModelCascadePasses({
      id: "fixture",
      complete: async (prompt) => {
        if (prompt.includes("CANDIDATE pass")) {
          return JSON.stringify({ entities: [{ name: "vendor reconciliation policy" }] });
        }
        if (prompt.includes("TYPING pass")) {
          return JSON.stringify({ types: [{ name: "vendor reconciliation policy", typeId: "policy" }] });
        }
        return JSON.stringify({ relations: [] });
      }
    });
    const result = await extractMemoryCascade(text, { passes });
    const policy = result.entities.find((entity) => entity.normalizedName === "vendor reconciliation policy");
    expect(policy?.stage).toBe("model");
    expect(policy?.typeId).toBe("policy");
    expect(result.stats.passFallbacks).toEqual([]);
  });

  it("NEGATIVE: the typing pass may not RE-type an entity the deterministic typer already typed", async () => {
    const passes = createModelCascadePasses({
      id: "fixture",
      complete: async (prompt) =>
        prompt.includes("TYPING pass")
          ? JSON.stringify({ types: [{ name: "vendor reconciliation policy", typeId: "person" }] })
          : JSON.stringify({ entities: [], relations: [] })
    });
    const result = await extractMemoryCascade("the vendor reconciliation policy applies.", { passes });
    const policy = result.entities.find((entity) => entity.normalizedName === "vendor reconciliation policy");
    expect(policy?.typeId).toBe("policy");
  });

  it("NEGATIVE: an undeclared type id is discarded rather than stored uninterpretable", async () => {
    // `nightly build` is a phrase the deterministic typer cannot type, so the typing pass is genuinely
    // consulted about it — which is the only way this negative can be meaningful.
    const passes = createModelCascadePasses({
      id: "fixture",
      complete: async (prompt) =>
        prompt.includes("TYPING pass")
          ? JSON.stringify({ types: [{ name: "nightly build", typeId: "wingding" }] })
          : JSON.stringify({ entities: [], relations: [] })
    });
    const result = await extractMemoryCascade("The nightly build broke last Tuesday.", { passes });
    const build = result.entities.find((entity) => entity.normalizedName === "nightly build");
    expect(build).toBeDefined();
    expect(build?.typeId).toBeUndefined();
  });

  it("NEGATIVE: the relation pass may not introduce an entity through the relation door", async () => {
    const passes = createModelCascadePasses({
      id: "fixture",
      complete: async (prompt) =>
        prompt.includes("RELATION pass")
          ? JSON.stringify({
              relations: [{ subject: "Ghost Corp", predicate: "owns", object: "Phantom Ltd" }]
            })
          : JSON.stringify({ entities: [], types: [] })
    });
    const result = await extractMemoryCascade("Acme Holdings owns the Riverton Warehouse.", { passes });
    expect(result.entities.map((entity) => entity.normalizedName)).not.toContain("ghost corp");
    expect(result.relations.every((relation) => !relation.subjectId.includes("ghost"))).toBe(true);
  });

  it("the typing pass is not even asked when the deterministic typer left nothing untyped", async () => {
    let asked = false;
    const result = await extractMemoryCascade("the vendor reconciliation policy applies.", {
      passes: {
        typing: {
          id: "counted",
          propose: async () => {
            asked = true;
            return [];
          }
        }
      }
    });
    // Every entity typed ⇒ the expensive call is skipped entirely. If any survives untyped the pass
    // runs, which is correct; what must never happen is asking it about a settled question.
    expect(asked).toBe(result.stats.untypedEntities > 0);
  });
});

describe("the three parsers — untrusted text in, proposals out, never a throw", () => {
  it("parses each shape and ignores the others", () => {
    expect(parseCandidates('{"entities":[{"name":"Acme"}]}')).toEqual([{ name: "Acme" }]);
    expect(parseTypes('{"types":[{"name":"Acme","typeId":"organization"}]}')).toEqual([
      { name: "Acme", typeId: "organization" }
    ]);
    expect(parseRelations('{"relations":[{"subject":"a","predicate":"owns","object":"b"}]}')).toEqual([
      { subject: "a", predicate: "owns", object: "b" }
    ]);
  });

  it("drops malformed members individually rather than failing the whole proposal", () => {
    expect(parseCandidates('{"entities":[{"name":"Acme"},{"name":42},{"nope":1},{"name":"x"}]}')).toEqual([
      { name: "Acme" }
    ]);
    expect(parseTypes('{"types":[{"name":"Acme"},{"name":"Acme","typeId":"organization"}]}')).toHaveLength(1);
    expect(parseRelations('{"relations":[{"subject":"a","predicate":"owns"},{"subject":"a","predicate":"owns","object":"b"}]}')).toHaveLength(1);
  });

  it("never throws on prose, a fence, or broken JSON", () => {
    for (const raw of ["I could not do that.", "```json\n{ broken", "", "null"]) {
      expect(parseCandidates(raw)).toEqual([]);
      expect(parseTypes(raw)).toEqual([]);
      expect(parseRelations(raw)).toEqual([]);
    }
    expect(parseCandidates('```json\n{"entities":[{"name":"Acme"}]}\n```')).toEqual([{ name: "Acme" }]);
  });

  it("renders the real ontology into each prompt, so the model is told the schema it must satisfy", async () => {
    const prompts: string[] = [];
    const passes = createModelCascadePasses({
      id: "fixture",
      complete: async (prompt) => {
        prompts.push(prompt);
        return "{}";
      }
    });
    await extractMemoryCascade("Acme Holdings owns the Riverton Warehouse.", { passes });
    expect(prompts.some((prompt) => prompt.includes("CANDIDATE pass"))).toBe(true);
    const relationPrompt = prompts.find((prompt) => prompt.includes("RELATION pass"));
    expect(relationPrompt).toContain("owns:");
    expect(relationPrompt).toContain("subject ∈ [person, organization]");
    expect(defaultMemoryOntology().entityTypeIds.length).toBeGreaterThan(0);
  });
});
