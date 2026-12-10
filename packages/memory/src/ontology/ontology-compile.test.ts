/**
 * Compiling a declared ontology refuses every schema defect with a typed code, and a compiled ontology
 * types mentions by ranked evidence and judges relations by domain / range, telling a real violation
 * ("refused") from an absent type ("unverified").
 */
import { describe, expect, it } from "vitest";
import { ONTOLOGY_CUE_WINDOW, ONTOLOGY_EVIDENCE_CONFIDENCE, compileMemoryOntology, type MemoryOntologySpec } from "./index.js";

const spec = (over: Partial<MemoryOntologySpec> = {}): MemoryOntologySpec => ({
  id: "t", version: "1",
  entityTypes: [
    { id: "service", description: "A running service", patterns: ["-api$"], cues: ["deployed"] },
    { id: "file", description: "A source file", surfaceKinds: ["path"] },
    { id: "thing", description: "Any thing" },
    { id: "payments-service", description: "Payments", parent: "service", patterns: ["^pay"] }
  ],
  relationTypes: [
    { id: "owns", domain: ["service"], range: ["file"], inverseOf: "owned_by" },
    { id: "owned_by", domain: ["file"], range: ["service"] },
    { id: "mentions", domain: ["*"], range: ["*"] }
  ],
  ...over
} as MemoryOntologySpec);

const codeOf = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? "no-code"; }
  return "none";
};

describe("compileMemoryOntology refuses schema defects", () => {
  it.each<[string, () => MemoryOntologySpec, string]>([
    ["blank id", () => spec({ id: " " }), "MEMONT_INVALID_SPEC"],
    ["blank version", () => spec({ version: "" }), "MEMONT_INVALID_SPEC"],
    ["no entity types", () => spec({ entityTypes: [] }), "MEMONT_INVALID_SPEC"],
    ["relationTypes not an array", () => spec({ relationTypes: undefined as never }), "MEMONT_INVALID_SPEC"],
    ["an entity type without id", () => spec({ entityTypes: [{ id: "", description: "d" }] }), "MEMONT_INVALID_SPEC"],
    ["an undocumented entity type", () => spec({ entityTypes: [{ id: "x", description: " " }] }), "MEMONT_INVALID_SPEC"],
    ["a duplicate entity type", () => spec({ entityTypes: [{ id: "x", description: "d" }, { id: "x", description: "e" }] }), "MEMONT_DUPLICATE_TYPE"],
    ["an unknown parent", () => spec({ entityTypes: [{ id: "x", description: "d", parent: "ghost" }] }), "MEMONT_UNKNOWN_PARENT"],
    ["a parent cycle", () => spec({ entityTypes: [{ id: "a", description: "d", parent: "b" }, { id: "b", description: "d", parent: "a" }] }), "MEMONT_PARENT_CYCLE"],
    ["an empty pattern", () => spec({ entityTypes: [{ id: "x", description: "d", patterns: [""] }] }), "MEMONT_INVALID_PATTERN"],
    ["a pattern that does not compile", () => spec({ entityTypes: [{ id: "x", description: "d", patterns: ["(unclosed"] }] }), "MEMONT_INVALID_PATTERN"],
    ["a relation without id", () => spec({ relationTypes: [{ id: "", domain: ["*"], range: ["*"] }] }), "MEMONT_INVALID_SPEC"],
    ["a duplicate relation", () => spec({ relationTypes: [{ id: "r", domain: ["*"], range: ["*"] }, { id: "r", domain: ["*"], range: ["*"] }] }), "MEMONT_DUPLICATE_RELATION"],
    ["an empty domain", () => spec({ relationTypes: [{ id: "r", domain: [], range: ["*"] }] }), "MEMONT_INVALID_SPEC"],
    ["an empty range", () => spec({ relationTypes: [{ id: "r", domain: ["*"], range: [] }] }), "MEMONT_INVALID_SPEC"],
    ["an unknown domain type", () => spec({ relationTypes: [{ id: "r", domain: ["ghost"], range: ["*"] }] }), "MEMONT_UNKNOWN_DOMAIN"],
    ["an unknown range type", () => spec({ relationTypes: [{ id: "r", domain: ["*"], range: ["ghost"] }] }), "MEMONT_UNKNOWN_RANGE"],
    ["an unknown inverse", () => spec({ relationTypes: [{ id: "r", domain: ["*"], range: ["*"], inverseOf: "ghost" }] }), "MEMONT_UNKNOWN_INVERSE"]
  ])("%s", (_name, make, code) => {
    expect(codeOf(() => compileMemoryOntology(make()))).toBe(code);
  });

  it("a forward parent reference is legal (declaration order does not constrain a hierarchy)", () => {
    const o = compileMemoryOntology(spec({ entityTypes: [{ id: "child", description: "d", parent: "root" }, { id: "root", description: "d" }], relationTypes: [] }));
    expect(o.isA("child", "root")).toBe(true);
    expect(o.isA("root", "child")).toBe(false);
  });
});

describe("a compiled ontology", () => {
  const o = compileMemoryOntology(spec());

  it("exposes its declarations and the is-a closure through the parent chain", () => {
    expect(o).toMatchObject({ protocol: "omega-memory-ontology/v0", id: "t", version: "1" });
    expect(o.entityTypeIds).toEqual(["service", "file", "thing", "payments-service"]);
    expect(o.relationTypeIds).toEqual(["owns", "owned_by", "mentions"]);
    expect(o.entityType("file")?.description).toBe("A source file");
    expect(o.entityType("ghost")).toBeUndefined();
    expect(o.relationType("owns")?.inverseOf).toBe("owned_by");
    expect(o.isA("payments-service", "service")).toBe(true);
    expect(o.isA("service", "payments-service")).toBe(false);
    expect(o.isA("service", "service")).toBe(true);
  });

  it("types a mention by the strongest evidence: pattern over cue over surface; earliest declaration breaks ties", () => {
    const byPattern = o.typeMention({ name: "billing-api", kind: "identifier" });
    expect(byPattern).toEqual({ typeId: "service", confidence: ONTOLOGY_EVIDENCE_CONFIDENCE.pattern, evidence: "pattern", matched: "-api$" });

    const byCue = o.typeMention({ name: "billing", kind: "proper", context: "We deployed billing last week." });
    expect(byCue).toMatchObject({ typeId: "service", evidence: "cue", matched: "deployed", confidence: ONTOLOGY_EVIDENCE_CONFIDENCE.cue });

    // pattern beats cue: payments matches ^pay even with a cue for "service" nearby
    expect(o.typeMention({ name: "payments", kind: "proper", context: "deployed payments" })).toMatchObject({ typeId: "payments-service", evidence: "pattern" });
  });

  it("a type with surfaceKinds only is a pure surface bucket, but a type with patterns is never assigned on surface alone", () => {
    const onlySurface = compileMemoryOntology(spec({ entityTypes: [{ id: "file", description: "f", surfaceKinds: ["path"] }, { id: "svc", description: "s", patterns: ["-api$"], surfaceKinds: ["path", "identifier"] }], relationTypes: [] }));
    expect(onlySurface.typeMention({ name: "src/a.ts", kind: "path" })).toMatchObject({ typeId: "file", evidence: "surface" });
    expect(onlySurface.typeMention({ name: "plain", kind: "identifier" })).toEqual({ typeId: undefined, confidence: 0, evidence: "none" });
    expect(onlySurface.typeMention({ name: "src/a.ts", kind: "tag" })).toEqual({ typeId: undefined, confidence: 0, evidence: "none" });
  });

  it("an empty or non-string name types nothing; a cue outside the context window does not count", () => {
    expect(o.typeMention({ name: "  ", kind: "proper" }).evidence).toBe("none");
    expect(o.typeMention({ name: undefined as never, kind: "proper" }).evidence).toBe("none");
    const far = `deployed ${"x".repeat(ONTOLOGY_CUE_WINDOW + 50)} billing`;
    expect(o.typeMention({ name: "billing", kind: "proper", context: far }).evidence).toBe("none");
    const explicitAt = o.typeMention({ name: "billing", kind: "proper", context: far, at: far.indexOf("billing") });
    expect(explicitAt.evidence).toBe("none");
    expect(o.typeMention({ name: "billing", kind: "proper", context: "deployed", at: -5 }).evidence).toBe("cue"); // negative index: whole context
    expect(o.typeMention({ name: "absent", kind: "proper", context: "we deployed it" }).evidence).toBe("cue"); // name not in context: whole context
  });

  it("admitsRelation: conforming, unknown relation, refused domain, refused range, and unverified (untyped) sides", () => {
    expect(o.admitsRelation("service", "owns", "file")).toMatchObject({ ok: true });
    expect(o.admitsRelation("payments-service", "owns", "file")).toMatchObject({ ok: true }); // subtype admitted
    expect(o.admitsRelation("service", "teleports", "file")).toMatchObject({ ok: false, violation: "unknown_relation" });
    expect(o.admitsRelation("file", "owns", "file")).toMatchObject({ ok: false, violation: "domain" });
    expect(o.admitsRelation("service", "owns", "service")).toMatchObject({ ok: false, violation: "range" });
    expect(o.admitsRelation(undefined, "owns", "file")).toMatchObject({ ok: false, unverified: true, violation: "domain" });
    expect(o.admitsRelation("service", "owns", undefined)).toMatchObject({ ok: false, unverified: true, violation: "range" });
    // a real violation outranks an absent type
    expect(o.admitsRelation("file", "owns", undefined)).toMatchObject({ ok: false, violation: "domain" });
    expect(o.admitsRelation("service", "owns", undefined).unverified).toBe(true);
    expect(o.admitsRelation(undefined, "mentions", undefined)).toMatchObject({ ok: true });
  });
});
