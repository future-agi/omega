import { describe, expect, it } from "vitest";

import {
  OMEGA_ARTIFACT_ATTESTATION_GENESIS,
  buildArtifactShareAttestation,
  buildArtifactShareReceipt,
  computeDeliverableId,
  verifyArtifactShareReceipt,
  type ArtifactShareAttestation,
  type ArtifactSharePayload
} from "./share.js";
import { verifyArtifactShareChain } from "./share-chain.js";

const SPEC = { title: "Launch plan", blocks: [{ kind: "p", text: "ship it" }] };
const SECRET = "s3cret-for-tests";
const SHARED = "2026-07-06T00:00:00.000Z";
const EXPIRES = "2026-07-13T00:00:00.000Z";

function payload(spec: unknown = SPEC): ArtifactSharePayload {
  return { id: computeDeliverableId("doc", spec), kind: "doc", title: "Launch plan", spec };
}

function attest(
  p: ArtifactSharePayload,
  over: Partial<{ shareId: string; sharedAt: string; expiresAt: string; sequence: number; previousHash: string }> = {}
): ArtifactShareAttestation {
  return buildArtifactShareAttestation({
    shareId: "share-1",
    artifactId: p.id,
    kind: p.kind,
    title: p.title,
    sharedAt: SHARED,
    expiresAt: EXPIRES,
    sequence: 0,
    previousHash: OMEGA_ARTIFACT_ATTESTATION_GENESIS,
    secret: SECRET,
    ...over
  });
}

function receiptFor(p = payload(), over: Parameters<typeof attest>[1] = {}) {
  const attestation = attest(p, over);
  return buildArtifactShareReceipt({ artifact: p, attestation, sharedAt: attestation.sharedAt, expiresAt: attestation.expiresAt });
}

describe("share lifetime: expiry", () => {
  it("is ok one millisecond before expiry and an `expired` violation at and after it", () => {
    const r = receiptFor();
    const expiresMs = Date.parse(EXPIRES);
    expect(verifyArtifactShareReceipt(r, { now: expiresMs - 1 }).ok).toBe(true);
    for (const now of [expiresMs, expiresMs + 1, new Date(expiresMs + 86_400_000), "2027-01-01T00:00:00.000Z"]) {
      const res = verifyArtifactShareReceipt(r, { now });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toEqual(["expired"]);
    }
  });

  it("does not check expiry unless the caller supplies a clock (the offline check stays offline)", () => {
    expect(verifyArtifactShareReceipt(receiptFor()).ok).toBe(true);
  });

  it("rejects an unparseable clock instead of treating the share as unexpired", () => {
    expect(() => verifyArtifactShareReceipt(receiptFor(), { now: "yesterday-ish" })).toThrow(/now/);
    expect(() => verifyArtifactShareReceipt(receiptFor(), { now: Number.NaN })).toThrow(/now/);
  });

  it("uses the SEALED expiry: stretching the outer expiresAt does not revive an expired share", () => {
    const r = receiptFor();
    const stretched = JSON.parse(JSON.stringify(r));
    stretched.expiresAt = "2099-01-01T00:00:00.000Z";
    const res = verifyArtifactShareReceipt(stretched, { now: Date.parse(EXPIRES) + 1000 });
    expect(res.ok).toBe(false);
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("expired");
    expect(codes).toContain("lifetime_mismatch");
  });

  it("flags an attestation whose sealed expiry is not a date as malformed under a clock", () => {
    const p = payload();
    const bad = attest(p, { expiresAt: "never" });
    const r = buildArtifactShareReceipt({ artifact: p, attestation: bad, sharedAt: SHARED, expiresAt: "never" });
    const res = verifyArtifactShareReceipt(r, { now: SHARED });
    expect(res.ok).toBe(false);
    expect(res.violations.map((v) => v.code)).toContain("malformed");
  });
});

describe("share lifetime: revocation and lifetime tamper", () => {
  it("reports `revoked` for a share id on the revocation list, and only for that share", () => {
    const r = receiptFor();
    const revoked = verifyArtifactShareReceipt(r, { revokedShareIds: new Set(["share-1"]) });
    expect(revoked.ok).toBe(false);
    expect(revoked.violations.map((v) => v.code)).toEqual(["revoked"]);
    expect(verifyArtifactShareReceipt(r, { revokedShareIds: ["share-2", "share-10"] }).ok).toBe(true);
    expect(verifyArtifactShareReceipt(r, { revokedShareIds: [] }).ok).toBe(true);
  });

  it("a revoked AND expired share reports both", () => {
    const res = verifyArtifactShareReceipt(receiptFor(), {
      revokedShareIds: ["share-1"],
      now: Date.parse(EXPIRES) + 5
    });
    expect(res.violations.map((v) => v.code).sort()).toEqual(["expired", "revoked"]);
  });

  it("flags an outer sharedAt or expiresAt that disagrees with the sealed attestation", () => {
    for (const field of ["sharedAt", "expiresAt"] as const) {
      const forged = JSON.parse(JSON.stringify(receiptFor()));
      forged[field] = "2030-01-01T00:00:00.000Z";
      const res = verifyArtifactShareReceipt(forged, { secret: SECRET });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => v.code)).toEqual(["lifetime_mismatch"]);
      // the content address and the signature are untouched: only the lifetime check can see this edit
      expect(res.contentAddressVerified).toBe(true);
      expect(res.signatureVerified).toBe(true);
    }
  });
});

describe("share ledger chain", () => {
  function chain(n: number): ArtifactShareAttestation[] {
    const p = payload();
    const out: ArtifactShareAttestation[] = [];
    for (let i = 0; i < n; i++) {
      out.push(
        attest(p, {
          shareId: `share-${i + 1}`,
          sequence: i,
          previousHash: i === 0 ? OMEGA_ARTIFACT_ATTESTATION_GENESIS : out[i - 1]!.hash
        })
      );
    }
    return out;
  }

  it("accepts an intact chain (and the empty chain) and reports its length", () => {
    expect(verifyArtifactShareChain(chain(5), { secret: SECRET })).toMatchObject({ ok: true, length: 5, violations: [] });
    expect(verifyArtifactShareChain([])).toMatchObject({ ok: true, length: 0 });
  });

  it("names the first broken link when an attestation in the middle is edited", () => {
    const c = chain(4);
    c[2] = { ...c[2]!, title: "edited" };
    const res = verifyArtifactShareChain(c);
    expect(res.ok).toBe(false);
    expect(res.violations[0]).toMatchObject({ code: "attestation_hash_mismatch", index: 2 });
  });

  it("flags a removed entry (previous-hash gap and sequence gap)", () => {
    const c = chain(4);
    c.splice(1, 1);
    const res = verifyArtifactShareChain(c);
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.code === "chain_link_mismatch" && v.index === 1)).toBe(true);
    expect(res.violations.some((v) => v.code === "chain_sequence_mismatch" && v.index === 1)).toBe(true);
  });

  it("flags a reordered chain and a first entry that does not start at genesis", () => {
    const c = chain(3);
    const swapped = [c[1]!, c[0]!, c[2]!];
    expect(verifyArtifactShareChain(swapped).ok).toBe(false);
    const res = verifyArtifactShareChain(c.slice(1));
    expect(res.violations.some((v) => v.code === "chain_link_mismatch" && v.index === 0)).toBe(true);
  });

  it("flags a duplicated share id and a wrong signature", () => {
    const c = chain(2);
    const dup = attest(payload(), { shareId: "share-1", sequence: 2, previousHash: c[1]!.hash });
    const res = verifyArtifactShareChain([...c, dup]);
    expect(res.violations.map((v) => v.code)).toContain("duplicate_share_id");
    const bad = verifyArtifactShareChain(c, { secret: "wrong" });
    expect(bad.violations.every((v) => v.code === "signature_mismatch")).toBe(true);
    expect(bad.violations).toHaveLength(2);
  });

  it("throws only when the input is not an array of objects", () => {
    expect(() => verifyArtifactShareChain("nope" as never)).toThrow(/array/);
    const res = verifyArtifactShareChain([null as never]);
    expect(res.ok).toBe(false);
    expect(res.violations[0]).toMatchObject({ code: "malformed", index: 0 });
  });
});

describe("share receipt: structural invalid input", () => {
  it("never throws on a hostile-but-share-shaped receipt; reports malformed instead", () => {
    for (const hostile of [
      { protocol: "omega-artifact-share/v1" },
      { protocol: "omega-artifact-share/v1", artifact: [], attestation: "x", verification: 7 },
      { protocol: "omega-artifact-share/v1", artifact: { kind: "nope", id: 4 }, attestation: { hash: 5 } }
    ]) {
      const res = verifyArtifactShareReceipt(hostile);
      expect(res.ok).toBe(false);
      expect(res.violations.length).toBeGreaterThan(0);
    }
  });

  it("key order of the spec does not change the verdict, a changed number does", () => {
    const p = payload({ b: 2, a: 1 });
    const r = receiptFor(p);
    const reordered = JSON.parse(JSON.stringify(r));
    reordered.artifact.spec = { a: 1, b: 2 };
    expect(verifyArtifactShareReceipt(reordered).ok).toBe(true);
    reordered.artifact.spec = { a: 1, b: 3 };
    expect(verifyArtifactShareReceipt(reordered).contentAddressVerified).toBe(false);
  });
});
