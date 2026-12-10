import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_ONTOLOGY_SPEC,
  MemoryOntologyError,
  ONTOLOGY_EVIDENCE_CONFIDENCE,
  compileMemoryOntology,
  defaultMemoryOntology,
  type MemoryOntologySpec
} from "./harness-os-memory-ontology.js";

/**
 * The ontology layer.
 *
 * Two properties are under test and nothing else matters as much:
 *
 *  1. **Compilation fails loudly on every schema defect.** Each rejection below corresponds to a
 *     defect that would otherwise degrade recall SILENTLY — a shadowed type, a dead constraint, a
 *     pattern that never compiles. The project's standing lesson is that a silent misconfiguration
 *     reads as a feature that "does not work"; these tests are the guard.
 *  2. **Domain/range conformance actually bites, and demotes rather than deletes.** The demotion
 *     itself is asserted in the cascade test; here we assert the verdict is refused with the correct
 *     `violation` side, which is what the cascade keys off.
 */

const minimal: MemoryOntologySpec = {
  id: "test-ontology",
  version: "0.0.1",
  entityTypes: [
    { id: "thing", label: "Thing", description: "root" },
    { id: "actor", label: "Actor", description: "someone who acts", parent: "thing", patterns: ["^acme"] },
    { id: "asset", label: "Asset", description: "something owned", parent: "thing", cues: ["ledger"] }
  ],
  relationTypes: [
    { id: "owns", label: "owns", description: "custody", domain: ["actor"], range: ["asset"] },
    { id: "co_occurs_with", label: "co-occurs", description: "fallback", domain: ["*"], range: ["*"] }
  ]
};

describe("compileMemoryOntology — fail-closed schema validation", () => {
  it("rejects a duplicate entity type instead of silently shadowing the first", () => {
    const spec: MemoryOntologySpec = {
      ...minimal,
      entityTypes: [...minimal.entityTypes, { id: "actor", label: "Actor again", description: "shadow" }]
    };
    expect(() => compileMemoryOntology(spec)).toThrowError(MemoryOntologyError);
    try {
      compileMemoryOntology(spec);
    } catch (error) {
      expect((error as MemoryOntologyError).code).toBe("MEMONT_DUPLICATE_TYPE");
    }
  });

  it("rejects an unknown parent — otherwise every isA() through that branch quietly narrows", () => {
    const spec: MemoryOntologySpec = {
      ...minimal,
      entityTypes: [...minimal.entityTypes, { id: "orphan", label: "Orphan", description: "x", parent: "nope" }]
    };
    expect(() => compileMemoryOntology(spec)).toThrowError(/unknown parent/i);
  });

  it("rejects a parent cycle — otherwise isA() would not terminate", () => {
    const spec: MemoryOntologySpec = {
      id: "cyclic",
      version: "0.0.1",
      entityTypes: [
        { id: "a", label: "A", description: "a", parent: "b" },
        { id: "b", label: "B", description: "b", parent: "a" }
      ],
      relationTypes: []
    };
    expect(() => compileMemoryOntology(spec)).toThrowError(/parent cycle/i);
  });

  it("rejects a relation naming an unknown domain type — a constraint that admits nothing", () => {
    const spec: MemoryOntologySpec = {
      ...minimal,
      relationTypes: [{ id: "rents", label: "rents", description: "x", domain: ["ghost"], range: ["asset"] }]
    };
    expect(() => compileMemoryOntology(spec)).toThrowError(/unknown domain type/i);
  });

  it("rejects a pattern that does not compile — it would type nothing, forever, invisibly", () => {
    const spec: MemoryOntologySpec = {
      ...minimal,
      entityTypes: [...minimal.entityTypes, { id: "broken", label: "B", description: "b", patterns: ["([unclosed"] }]
    };
    expect(() => compileMemoryOntology(spec)).toThrowError(/does not compile/i);
  });

  it("rejects an undocumented type — a type nobody can apply consistently", () => {
    const spec = {
      ...minimal,
      entityTypes: [...minimal.entityTypes, { id: "mystery", label: "M", description: "" }]
    } as MemoryOntologySpec;
    expect(() => compileMemoryOntology(spec)).toThrowError(/needs a description/i);
  });
});

describe("typeMention — deterministic, ranked evidence", () => {
  const ontology = compileMemoryOntology(minimal);

  it("prefers an intrinsic pattern match over a neighbourhood cue", () => {
    const assignment = ontology.typeMention({
      name: "Acme Holdings",
      kind: "proper",
      context: "the ledger shows Acme Holdings",
      at: "the ledger shows ".length
    });
    expect(assignment.typeId).toBe("actor");
    expect(assignment.evidence).toBe("pattern");
    expect(assignment.matched).toBe("^acme");
    expect(assignment.confidence).toBe(ONTOLOGY_EVIDENCE_CONFIDENCE.pattern);
  });

  it("falls back to a cue when no pattern matches, and reports which cue", () => {
    const assignment = ontology.typeMention({
      name: "Widget Stock",
      kind: "proper",
      context: "the ledger records Widget Stock",
      at: "the ledger records ".length
    });
    expect(assignment.typeId).toBe("asset");
    expect(assignment.evidence).toBe("cue");
    expect(assignment.matched).toBe("ledger");
  });

  it("refuses to type a mention on surface compatibility alone when the type declares evidence", () => {
    // `actor` and `asset` both declare evidence and neither matched; `thing` declares no surfaceKinds
    // so it is not a surface bucket either. The honest answer is "untyped", not "probably an actor".
    const assignment = ontology.typeMention({ name: "Zzz Qqq", kind: "proper", context: "Zzz Qqq happened" });
    expect(assignment.typeId).toBeUndefined();
    expect(assignment.evidence).toBe("none");
  });

  it("is pure: the same mention types identically every time", () => {
    const input = { name: "Acme Holdings", kind: "proper" as const, context: "Acme Holdings filed" };
    expect(ontology.typeMention(input)).toEqual(ontology.typeMention(input));
  });
});

describe("admitsRelation — domain and range constraints bite", () => {
  const ontology = compileMemoryOntology(minimal);

  it("admits a conforming relation", () => {
    expect(ontology.admitsRelation("actor", "owns", "asset").ok).toBe(true);
  });

  it("refuses when the SUBJECT is outside the domain, and says so", () => {
    const verdict = ontology.admitsRelation("asset", "owns", "asset");
    expect(verdict.ok).toBe(false);
    expect(verdict.violation).toBe("domain");
    expect(verdict.reason).toMatch(/outside the domain/i);
  });

  it("refuses when the OBJECT is outside the range", () => {
    const verdict = ontology.admitsRelation("actor", "owns", "actor");
    expect(verdict.ok).toBe(false);
    expect(verdict.violation).toBe("range");
  });

  it("fails closed on an untyped endpoint rather than assuming it fits", () => {
    expect(ontology.admitsRelation(undefined, "owns", "asset").ok).toBe(false);
    expect(ontology.admitsRelation("actor", "owns", undefined).ok).toBe(false);
  });

  it("admits an untyped endpoint under an explicitly unconstrained relation", () => {
    expect(ontology.admitsRelation(undefined, "co_occurs_with", undefined).ok).toBe(true);
  });

  it("refuses an undeclared relation id", () => {
    const verdict = ontology.admitsRelation("actor", "teleports_to", "asset");
    expect(verdict.ok).toBe(false);
    expect(verdict.violation).toBe("unknown_relation");
  });

  it("checks membership through the subtype hierarchy", () => {
    const hierarchical = compileMemoryOntology({
      id: "h",
      version: "1",
      entityTypes: [
        { id: "actor", label: "A", description: "a" },
        { id: "person", label: "P", description: "p", parent: "actor" },
        { id: "asset", label: "S", description: "s" }
      ],
      relationTypes: [{ id: "owns", label: "o", description: "o", domain: ["actor"], range: ["asset"] }]
    });
    expect(hierarchical.isA("person", "actor")).toBe(true);
    expect(hierarchical.isA("asset", "actor")).toBe(false);
    expect(hierarchical.admitsRelation("person", "owns", "asset").ok).toBe(true);
  });
});

describe("the default ontology", () => {
  it("compiles", () => {
    const ontology = defaultMemoryOntology();
    expect(ontology.id).toBe(DEFAULT_MEMORY_ONTOLOGY_SPEC.id);
    expect(ontology.entityTypeIds.length).toBeGreaterThan(5);
    expect(ontology.relationTypeIds).toContain("co_occurs_with");
  });

  it("is cached — a second call returns the same compiled instance", () => {
    expect(defaultMemoryOntology()).toBe(defaultMemoryOntology());
  });

  it("catches the canonical typing error: a document cannot OWN anything", () => {
    const ontology = defaultMemoryOntology();
    expect(ontology.admitsRelation("document", "owns", "organization").ok).toBe(false);
    expect(ontology.admitsRelation("organization", "owns", "document").ok).toBe(true);
  });

  it("names no benchmark, dataset, customer or product anywhere in its spec", () => {
    // The rule from the field study: per-corpus tuning is legitimate benchmark practice and
    // illegitimate as a shipped default. This asserts the default table stayed generic.
    const serialized = JSON.stringify(DEFAULT_MEMORY_ONTOLOGY_SPEC).toLowerCase();
    for (const forbidden of ["locomo", "longmemeval", "hotpot", "musique", "beam", "gaia", "swe-bench", "webarena"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("types money, a policy and a system from their own text", () => {
    const ontology = defaultMemoryOntology();
    expect(ontology.typeMention({ name: "$4,200", kind: "identifier" }).typeId).toBe("money");
    expect(ontology.typeMention({ name: "escalation policy", kind: "proper" }).typeId).toBe("policy");
    expect(ontology.typeMention({ name: "billing service", kind: "proper" }).typeId).toBe("system");
  });
});
