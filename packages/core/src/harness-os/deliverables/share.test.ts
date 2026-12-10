import { describe, expect, it } from "vitest";

import {
  OMEGA_ARTIFACT_ATTESTATION_GENESIS,
  OMEGA_ARTIFACT_SHARE_PROTOCOL,
  buildArtifactShareAttestation,
  buildArtifactShareReceipt,
  computeDeliverableId,
  isDeliverableId,
  verifyArtifactShareReceipt,
  type ArtifactSharePayload
} from "./share.js";

const KIND = "sheet" as const;
const SPEC = { title: "Q3 Budget", sheets: [{ name: "P&L", columns: [{ header: "Item" }], rows: [["Rent", 1200]] }] };

/** A payload whose id is the REAL content-address of its {kind, spec} (an authentic artifact). */
function authenticPayload(spec: unknown = SPEC): ArtifactSharePayload {
  return { id: computeDeliverableId(KIND, spec), kind: KIND, title: "Q3 Budget", spec };
}

function receipt(payload: ArtifactSharePayload, secret?: string) {
  const attestation = buildArtifactShareAttestation({
    shareId: "share-1",
    artifactId: payload.id,
    kind: payload.kind,
    title: payload.title,
    sharedAt: "2026-07-06T00:00:00.000Z",
    expiresAt: "2026-07-13T00:00:00.000Z",
    sequence: 0,
    previousHash: OMEGA_ARTIFACT_ATTESTATION_GENESIS,
    ...(secret !== undefined ? { secret } : {})
  });
  return buildArtifactShareReceipt({
    artifact: payload,
    attestation,
    sharedAt: "2026-07-06T00:00:00.000Z",
    expiresAt: "2026-07-13T00:00:00.000Z"
  });
}

describe("computeDeliverableId", () => {
  it("is a valid sha256- id and is key-order-independent", () => {
    const a = computeDeliverableId(KIND, { x: 1, y: 2 });
    const b = computeDeliverableId(KIND, { y: 2, x: 1 });
    expect(isDeliverableId(a)).toBe(true);
    expect(a).toBe(b); // canonicalization sorts keys
  });

  it("changes when the spec changes (a single edit re-addresses)", () => {
    expect(computeDeliverableId(KIND, { v: 1 })).not.toBe(computeDeliverableId(KIND, { v: 2 }));
  });
});

describe("verifyArtifactShareReceipt", () => {
  it("verifies an authentic receipt offline (content-address + attestation)", () => {
    const result = verifyArtifactShareReceipt(receipt(authenticPayload()));
    expect(result.ok).toBe(true);
    expect(result.contentAddressVerified).toBe(true);
    expect(result.attestationVerified).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("FAILS when the shared spec is tampered (content_address_mismatch)", () => {
    const authentic = receipt(authenticPayload());
    // Tamper: flip a cell value but keep the original (authentic) id.
    const tampered = {
      ...authentic,
      artifact: { ...authentic.artifact, spec: { ...SPEC, sheets: [{ ...SPEC.sheets[0], rows: [["Rent", 9999]] }] } }
    };
    const result = verifyArtifactShareReceipt(tampered);
    expect(result.ok).toBe(false);
    expect(result.contentAddressVerified).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("content_address_mismatch");
  });

  it("FAILS when the attestation body is tampered (attestation_hash_mismatch)", () => {
    const authentic = receipt(authenticPayload());
    const tampered = { ...authentic, attestation: { ...authentic.attestation, sharedAt: "1999-01-01T00:00:00.000Z" } };
    const result = verifyArtifactShareReceipt(tampered);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("attestation_hash_mismatch");
  });

  it("verifies the HMAC signature when the secret is supplied, and rejects a wrong secret", () => {
    const signed = receipt(authenticPayload(), "server-secret");
    expect(signed.attestation.signature).toBeTypeOf("string");
    expect(verifyArtifactShareReceipt(signed, { secret: "server-secret" }).signatureVerified).toBe(true);
    const wrong = verifyArtifactShareReceipt(signed, { secret: "attacker-secret" });
    expect(wrong.ok).toBe(false);
    expect(wrong.signatureVerified).toBe(false);
    expect(wrong.violations.map((v) => v.code)).toContain("signature_mismatch");
  });

  it("flags a receipt whose attestation names a different artifact", () => {
    const authentic = receipt(authenticPayload());
    const tampered = { ...authentic, attestation: { ...authentic.attestation, artifactId: computeDeliverableId(KIND, { other: true }) } };
    const result = verifyArtifactShareReceipt(tampered);
    // The attestation hash covers artifactId, so this trips BOTH the hash + the cross-check.
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("attestation_artifact_mismatch");
  });

  it("throws only for a structurally non-share object", () => {
    expect(() => verifyArtifactShareReceipt({ protocol: "nope" })).toThrow();
    expect(() => verifyArtifactShareReceipt(null)).toThrow();
  });

  it("stamps the share protocol on the receipt", () => {
    expect(receipt(authenticPayload()).protocol).toBe(OMEGA_ARTIFACT_SHARE_PROTOCOL);
  });
});
