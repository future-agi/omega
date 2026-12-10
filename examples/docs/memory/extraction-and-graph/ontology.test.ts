import assert from "node:assert/strict";
import { test } from "node:test";
import { compileMemoryOntology, type MemoryOntologySpec } from "@omega/memory";
import { main } from "./ontology.ts";
import { TRIALS, trials } from "./trials-ontology.ts";

test("a domain ontology types from its own evidence and judges relations three ways", async () => {
  assert.deepEqual(await main(), {
    types: [
      "ZX-4410: compound (pattern) vs default untyped",
      "Placebo Arm: cohort (pattern) vs default untyped",
      "Kestrel: thing (surface) vs default untyped"
    ],
    verdicts: { verified: true, refused: "domain", unverified: true, unknown: "unknown_relation" },
    hierarchy: true
  });
  assert.equal(trials.id, "acme-clinical-trials");
});

test("compilation refuses every schema defect with its own code", () => {
  const broken = (patch: Partial<MemoryOntologySpec>) => ({ ...TRIALS, ...patch });
  const cases: [Partial<MemoryOntologySpec>, string][] = [
    [{ id: " " }, "MEMONT_INVALID_SPEC"],
    [{ entityTypes: [{ id: "a", label: "A", description: "" }] }, "MEMONT_INVALID_SPEC"],
    [{ entityTypes: [...TRIALS.entityTypes, TRIALS.entityTypes[0]!] }, "MEMONT_DUPLICATE_TYPE"],
    [{ entityTypes: [{ id: "a", label: "A", description: "a", parent: "b" }] }, "MEMONT_UNKNOWN_PARENT"],
    [{ entityTypes: [{ id: "a", label: "A", description: "a", parent: "a" }] }, "MEMONT_PARENT_CYCLE"],
    [{ entityTypes: [{ id: "a", label: "A", description: "a", patterns: ["([x"] }] }, "MEMONT_INVALID_PATTERN"],
    [{ relationTypes: [TRIALS.relationTypes[0]!, TRIALS.relationTypes[0]!] }, "MEMONT_DUPLICATE_RELATION"],
    [{ relationTypes: [{ id: "r", label: "r", description: "r", domain: ["x"], range: ["*"] }] }, "MEMONT_UNKNOWN_DOMAIN"],
    [{ relationTypes: [{ id: "r", label: "r", description: "r", domain: ["*"], range: ["x"] }] }, "MEMONT_UNKNOWN_RANGE"],
    [{ relationTypes: [{ id: "r", label: "r", description: "r", domain: ["*"], range: ["*"], inverseOf: "q" }] }, "MEMONT_UNKNOWN_INVERSE"]
  ];
  for (const [patch, code] of cases) {
    assert.throws(() => compileMemoryOntology(broken(patch)), { code }, code);
  }
});
