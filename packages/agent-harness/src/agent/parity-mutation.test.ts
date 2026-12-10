// Fail-closed proof for the composition-reference parser: every structural mutation of a valid
// reference (drop a key, add an unknown key, swap a leaf's type) must be REJECTED with the typed
// OmegaAgentCompositionError, and the untouched reference must still round-trip. A parser that
// silently accepted any of these would let a forged or truncated reference pass the parity gate.
import { describe, expect, it } from "vitest";
import {
  OMEGA_AGENT_COMPOSITION_EXECUTION_MODE,
  OmegaAgentCompositionError,
  createOmegaAgentCompositionReference,
  fingerprintOmegaAgentCompositionIdentity,
  hashOmegaAgentCompositionJson,
  omegaAgentCompositionReferenceToJson,
  parseOmegaAgentCompositionReference,
  parseOmegaAgentCompositionReferenceJson,
  compareOmegaAgentCompositionReferences,
  type OmegaAgentCompositionReferenceInput
} from "./parity.js";

const promptHash = hashOmegaAgentCompositionJson({ prompt: "x" });

function input(): OmegaAgentCompositionReferenceInput {
  return {
    controller: { protocol: "omega-controller/v1", buildId: "b/v1", capabilities: [] },
    turnSemantics: { schema: "omega-turns/v1", config: { maxTurns: 42 } },
    delegation: { mechanismId: "omega-single-relay/v1", config: { maxDepth: 1 } },
    organProfile: { profileId: "full", resolvedOrgans: [{ id: "context-manager", config: { m: true } }] },
    policy: { schema: "omega-agent-policy/v4", document: { fs: "workspace" } },
    evidenceIdentityScheme: "omega-evidence-content-id/v1",
    executionMode: OMEGA_AGENT_COMPOSITION_EXECUTION_MODE,
    benchmarkSide: { decomposition: false, adversarialVerification: false, proofSearch: false },
    surface: {
      surfaceName: "product",
      promptHash,
      toolInventory: ["shell", { name: "read-file", contractHash: hashOmegaAgentCompositionJson({ i: 1 }) }],
      sandboxId: "sb/v1",
      approvalMode: "auto-approve",
      durabilityBackend: "ephemeral/v1",
      rsiEnabled: false
    }
  };
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const valid = JSON.parse(omegaAgentCompositionReferenceToJson(createOmegaAgentCompositionReference(input()))) as Json;

interface Mutation { readonly label: string; readonly doc: Json }

function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)) as T; }

function at(doc: Json, path: readonly (string | number)[]): { parent: any; key: string | number } {
  let parent: any = doc;
  for (const k of path.slice(0, -1)) parent = parent[k];
  return { parent, key: path[path.length - 1]! };
}

function mutations(): Mutation[] {
  const out: Mutation[] = [];
  const walk = (node: Json, path: (string | number)[]): void => {
    const label = `$${path.map((p) => `.${p}`).join("")}`;
    if (path.length > 0) {
      const wrong: Json = typeof node === "string" ? 7 : "not-the-right-type";
      const swapped = clone(valid);
      const { parent, key } = at(swapped, path);
      parent[key] = wrong;
      out.push({ label: `${label} retyped`, doc: swapped });
      if (!Array.isArray(at(valid, path).parent)) {
        const dropped = clone(valid);
        const d = at(dropped, path);
        delete d.parent[d.key];
        out.push({ label: `${label} dropped`, doc: dropped });
      }
    }
    if (node !== null && typeof node === "object" && !Array.isArray(node)) {
      const extra = clone(valid);
      const target = path.length === 0 ? extra : at(extra, path).parent[path[path.length - 1]!];
      (target as Record<string, Json>)["__unknown"] = 1;
      out.push({ label: `${label} +unknown key`, doc: extra });
    }
    if (Array.isArray(node)) node.forEach((c, i) => walk(c, [...path, i]));
    else if (node !== null && typeof node === "object") for (const [k, c] of Object.entries(node)) walk(c, [...path, k]);
  };
  walk(valid, []);
  return out;
}

describe("composition reference parser fails closed", () => {
  it("the unmutated reference parses and round-trips through JSON", () => {
    const ref = parseOmegaAgentCompositionReference(valid);
    expect(parseOmegaAgentCompositionReferenceJson(omegaAgentCompositionReferenceToJson(ref))).toEqual(ref);
    expect(fingerprintOmegaAgentCompositionIdentity(ref.composition)).toBe(ref.compositionFingerprint);
  });

  it("generates a meaningful mutation set", () => {
    expect(mutations().length).toBeGreaterThan(60);
  });

  it("rejects EVERY structural mutation with a typed composition error", () => {
    const accepted: string[] = [];
    for (const m of mutations()) {
      try {
        parseOmegaAgentCompositionReference(m.doc);
        accepted.push(m.label);
      } catch (error) {
        expect(error, m.label).toBeInstanceOf(OmegaAgentCompositionError);
      }
    }
    expect(accepted).toEqual([]);
  });

  it("rejects non-objects, missing references and bad JSON before looking inside", () => {
    for (const bad of [null, 5, "x", [], undefined]) expect(() => parseOmegaAgentCompositionReference(bad as never)).toThrow(OmegaAgentCompositionError);
    for (const bad of ["", "{not json", "[]", "null"]) expect(() => parseOmegaAgentCompositionReferenceJson(bad)).toThrow(OmegaAgentCompositionError);
    expect(() => parseOmegaAgentCompositionReferenceJson(5 as never)).toThrow(/non-empty string/);
  });

  it("a forged fingerprint over an edited composition is a fingerprint_mismatch, not accepted", () => {
    const forged = clone(valid) as any;
    forged.composition.policy.documentHash = hashOmegaAgentCompositionJson({ fs: "host-root" });
    expect(() => parseOmegaAgentCompositionReference(forged)).toThrow(expect.objectContaining({ code: "fingerprint_mismatch" }));
  });

  it("comparison separates composition drift from surface drift", () => {
    const a = createOmegaAgentCompositionReference(input());
    const surfaceOnly = createOmegaAgentCompositionReference({ ...input(), surface: { ...input().surface, surfaceName: "bench" } });
    const sCmp = compareOmegaAgentCompositionReferences(a, surfaceOnly);
    expect(sCmp.compositionFingerprintMatch).toBe(true);
    expect(sCmp.surfaceDifferences.map((d) => d.field)).toContain("surfaceName");
    const changed = createOmegaAgentCompositionReference({ ...input(), policy: { schema: "omega-agent-policy/v4", document: { fs: "other" } } });
    const cCmp = compareOmegaAgentCompositionReferences(a, changed);
    expect(cCmp.compositionFingerprintMatch).toBe(false);
    expect(cCmp.compositionDifferences.length).toBeGreaterThan(0);
  });
});
