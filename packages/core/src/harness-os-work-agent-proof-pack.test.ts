// Phase 12F — proof pack: build -> offline-verify round-trip, tamper detection, embed/reference modes.

import { describe, expect, it } from "vitest";
import { createGroundTruthReceipt, type GroundTruthReceipt } from "./harness-os-contracts.js";
import {
  OMEGA_PROOF_PACK_PROTOCOL,
  buildProofPack,
  verifyProofPack,
  type BuildProofPackInput,
  type ProofPack
} from "./harness-os/work-agent/index.js";
import {
  OMEGA_CITATION_BINDING_PROTOCOL,
  type CapturedSource,
  type CitationBindingResult
} from "./harness-os/work-agent/citation-binding.js";
import {
  OMEGA_RECONCILIATION_RECEIPT_PROTOCOL,
  type ReconciliationReceipt
} from "./harness-os/work-agent/reconciliation.js";
import { isWorkAgentError } from "./harness-os/work-agent/errors.js";
import { hashCanonical } from "./harness-os-memory-event-log.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const FIXED_NOW = () => "2026-07-03T00:00:00.000Z";

function receipt(): GroundTruthReceipt {
  return createGroundTruthReceipt({
    id: "gtr-1",
    generatedAt: "2026-07-03T00:00:00.000Z",
    subject: { kind: "task", id: "t1" },
    verifier: { id: "v", kind: "simulation", trustTier: "medium", independent: false, version: "test/v1" },
    checks: [{ id: "c1", status: "passed", oracleKind: "simulation", trustTier: "medium", assertions: ["answer=42"], summary: "ok" }]
  });
}

function citation(): { binding: CitationBindingResult; sources: readonly CapturedSource[] } {
  return {
    binding: {
      protocol: OMEGA_CITATION_BINDING_PROTOCOL,
      ok: true,
      bindings: [{ claimId: "claim-1", resolvedSourceIds: ["src-1"] }],
      refusals: [],
      unclaimedSources: []
    },
    sources: [{ id: "src-1", sourceUrl: "https://example.com/a", capturedAt: "2026-07-02T00:00:00.000Z", artifactHash: "a".repeat(64) }]
  };
}

function reconciliation(): ReconciliationReceipt {
  return { protocol: OMEGA_RECONCILIATION_RECEIPT_PROTOCOL, ok: true, checks: [], refusals: [] };
}

function fullInput(overrides: Partial<BuildProofPackInput> = {}): BuildProofPackInput {
  return {
    task: { id: "t1", title: "Research X", category: "research", summary: "did X" },
    answer: "the answer is 42",
    spend: { costUsd: 0.5, tokens: 100 },
    groundTruthReceipts: [receipt()],
    promotionRefs: ["promo_1"],
    artifacts: [
      { name: "report.md", mediaType: "text/markdown", content: enc("hello world") },
      { name: "big.bin", content: enc("x".repeat(1000)) } // > cutoff below -> referenced
    ],
    citation: citation(),
    reconciliation: [reconciliation()],
    embedMaxBytes: 100,
    now: FIXED_NOW,
    ...overrides
  };
}

describe("buildProofPack + verifyProofPack round-trip", () => {
  it("builds a versioned, sealed pack and verifies it offline", () => {
    const pack = buildProofPack(fullInput());
    expect(pack.protocol).toBe(OMEGA_PROOF_PACK_PROTOCOL);
    expect(pack.integrity.algorithm).toBe("sha256");
    expect(pack.integrity.hash).toMatch(/^[0-9a-f]{64}$/);

    const report = pack.artifacts.find((a) => a.name === "report.md")!;
    expect(report.storage.embedded).toBe(true);
    expect(report.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.bytes).toBe(11);

    const big = pack.artifacts.find((a) => a.name === "big.bin")!;
    expect(big.storage).toMatchObject({ embedded: false, reason: "oversize" });
    expect(big.bytes).toBe(1000);

    const v = verifyProofPack(pack);
    expect(v.ok).toBe(true);
    expect(v.violations).toHaveLength(0);
    expect(v.checkedArtifacts).toBe(2);
    expect(v.embeddedArtifacts).toBe(1);
  });

  it("is deterministic: identical inputs (fixed clock) yield an identical bundle hash", () => {
    expect(buildProofPack(fullInput()).integrity.hash).toBe(buildProofPack(fullInput()).integrity.hash);
  });
});

describe("verifyProofPack tamper detection", () => {
  it("accepts only a valid daemon request id outside the sealed proof body", () => {
    const response = { ...buildProofPack(fullInput()), request_id: "req_0123456789abcdef0123456789abcdef" };
    expect(verifyProofPack(response)).toMatchObject({ ok: true, violations: [] });

    const tampered = { ...response, answer: "the answer is 43" };
    expect(verifyProofPack(tampered).violations.map((x) => x.code)).toContain("integrity_mismatch");

    const { integrity: _integrity, request_id, ...portableBody } = response;
    const unknownExtensionBody = { ...portableBody, transport_context: "not a declared transport field" };
    const unknownExtension = {
      ...unknownExtensionBody,
      request_id,
      integrity: { algorithm: "sha256" as const, hash: hashCanonical(unknownExtensionBody) }
    };
    const unknownCodes = verifyProofPack(unknownExtension).violations.map((x) => x.code);
    expect(unknownCodes).toContain("unknown_top_level_field");
    expect(unknownCodes).not.toContain("integrity_mismatch");

    const malformedRequestIdBody = { ...portableBody, request_id: "request-0123456789abcdef" };
    const malformedRequestId = {
      ...malformedRequestIdBody,
      integrity: { algorithm: "sha256" as const, hash: hashCanonical(malformedRequestIdBody) }
    };
    const malformedCodes = verifyProofPack(malformedRequestId).violations.map((x) => x.code);
    expect(malformedCodes).toContain("invalid_transport_request_id");
    expect(malformedCodes).not.toContain("integrity_mismatch");

    const runEvidenceBody = { ...portableBody, runEvidence: { schemaVersion: "omega-proof-pack-run-evidence/v1" } };
    const withRunEvidence = {
      ...runEvidenceBody,
      request_id,
      integrity: { algorithm: "sha256" as const, hash: hashCanonical(runEvidenceBody) }
    };
    expect(verifyProofPack(withRunEvidence)).toMatchObject({ ok: true, violations: [] });
  });

  it("flags a flipped byte in an embedded artifact (hash + integrity)", () => {
    const pack = clone(buildProofPack(fullInput()));
    const report = pack.artifacts.find((a) => a.name === "report.md")!;
    // Replace the embedded content with DIFFERENT bytes of the same length.
    (report.storage as { content: string }).content = Buffer.from(enc("HELLO world")).toString("base64");
    const v = verifyProofPack(pack);
    expect(v.ok).toBe(false);
    const codes = v.violations.map((x) => x.code);
    expect(codes).toContain("artifact_hash_mismatch");
    expect(codes).toContain("integrity_mismatch"); // the seal covers the content too
  });

  it("flags an edited answer via the bundle integrity seal", () => {
    const pack = clone(buildProofPack(fullInput()));
    (pack as { answer: string }).answer = "the answer is 43";
    const v = verifyProofPack(pack);
    expect(v.ok).toBe(false);
    expect(v.violations.map((x) => x.code)).toContain("integrity_mismatch");
  });

  it("flags a truncated embedded artifact (size mismatch)", () => {
    const pack = clone(buildProofPack(fullInput()));
    const report = pack.artifacts.find((a) => a.name === "report.md")!;
    (report.storage as { content: string }).content = Buffer.from(enc("hello")).toString("base64");
    const codes = verifyProofPack(pack).violations.map((x) => x.code);
    expect(codes).toContain("artifact_size_mismatch");
  });
});

describe("proof pack reference mode (large / unavailable artifacts)", () => {
  it("references an artifact whose bytes are not provided, honestly and verifiably", () => {
    const pack = buildProofPack({
      task: { id: "t2" },
      answer: "a",
      artifacts: [{ name: "remote-dataset.csv", sha256: "b".repeat(64), bytes: 5_000_000 }],
      now: FIXED_NOW
    });
    expect(pack.artifacts[0]!.storage).toMatchObject({ embedded: false, reason: "content_unavailable" });
    expect(pack.artifacts[0]!.bytes).toBe(5_000_000);
    // Nothing to re-hash, so a reference-only pack still verifies.
    const v = verifyProofPack(pack);
    expect(v.ok).toBe(true);
    expect(v.embeddedArtifacts).toBe(0);
  });
});

describe("proof pack citation / reconciliation internal consistency", () => {
  it("flags a citation binding whose ok disagrees with its refusals", () => {
    const bad = citation();
    const pack = buildProofPack({
      task: { id: "t3" },
      answer: "a",
      citation: { binding: { ...bad.binding, ok: true, refusals: [{ code: "unsourced_claim", detail: "claim-9 has no source" }] }, sources: bad.sources },
      now: FIXED_NOW
    });
    expect(verifyProofPack(pack).violations.some((x) => x.code === "citation_inconsistent")).toBe(true);
  });

  it("flags a claim that resolves a source absent from the pack", () => {
    const pack = buildProofPack({
      task: { id: "t4" },
      answer: "a",
      citation: {
        binding: { protocol: OMEGA_CITATION_BINDING_PROTOCOL, ok: true, bindings: [{ claimId: "c1", resolvedSourceIds: ["ghost"] }], refusals: [], unclaimedSources: [] },
        sources: [{ id: "src-1", sourceUrl: "https://x", capturedAt: "2026-07-02T00:00:00.000Z", artifactHash: "a".repeat(64) }]
      },
      now: FIXED_NOW
    });
    const v = verifyProofPack(pack);
    expect(v.ok).toBe(false);
    expect(v.violations.find((x) => x.code === "citation_inconsistent")?.ref).toBe("c1");
  });

  it("flags a reconciliation receipt whose ok disagrees with its refusals", () => {
    const pack = buildProofPack({
      task: { id: "t5" },
      answer: "a",
      reconciliation: [{ protocol: OMEGA_RECONCILIATION_RECEIPT_PROTOCOL, ok: true, checks: [], refusals: [{ code: "unknown_dataset", detail: "no such dataset" }] }],
      now: FIXED_NOW
    });
    expect(verifyProofPack(pack).violations.some((x) => x.code === "reconciliation_inconsistent")).toBe(true);
  });
});

describe("proof pack structural guards", () => {
  it("throws a typed error for an empty task id or answer", () => {
    expect(() => buildProofPack({ task: { id: "" }, answer: "a" })).toThrow();
    try {
      buildProofPack({ task: { id: "  " }, answer: "a" });
    } catch (e) {
      expect(isWorkAgentError(e, "invalid_config")).toBe(true);
    }
  });

  it("throws for a referenced artifact missing a valid content address", () => {
    expect(() => buildProofPack({ task: { id: "t" }, answer: "a", artifacts: [{ name: "x.bin", bytes: 10 }] })).toThrow();
  });

  it("throws when verifying a non-proof-pack object", () => {
    expect(() => verifyProofPack({})).toThrow();
    expect(() => verifyProofPack({ protocol: OMEGA_PROOF_PACK_PROTOCOL })).toThrow(); // no integrity seal
  });
});

function clone(pack: ProofPack): ProofPack {
  return JSON.parse(JSON.stringify(pack)) as ProofPack;
}
