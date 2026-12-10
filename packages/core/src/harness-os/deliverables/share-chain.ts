/**
 * @module harness-os/deliverables/share-chain
 *
 * Verify a share LEDGER: the ordered list of attestations a deployment minted. Each attestation seals its own
 * body (`hash`), links to the one before it (`previousHash`), and may carry an HMAC `signature`. A removed,
 * reordered, edited or duplicated entry shows up as a typed violation with the index it was found at; nothing
 * here throws for a bad ledger (it is a normal verification outcome), only for input that is not an array.
 */

import { hashCanonical } from "../../harness-os-memory-event-log.js";
import { DeliverableError } from "./errors.js";
import { OMEGA_ARTIFACT_ATTESTATION_GENESIS, expectedAttestationSignature, signaturesEqual } from "./share.js";

export type ArtifactShareChainViolationCode =
  | "malformed"
  | "attestation_hash_mismatch"
  | "chain_link_mismatch"
  | "chain_sequence_mismatch"
  | "duplicate_share_id"
  | "signature_mismatch";

export interface ArtifactShareChainViolation {
  readonly code: ArtifactShareChainViolationCode;
  readonly index: number;
  readonly detail: string;
}

export interface ArtifactShareChainResult {
  readonly ok: boolean;
  readonly length: number;
  readonly violations: readonly ArtifactShareChainViolation[];
}

/** Check seal, link, sequence, uniqueness (and signature when `secret` is given) of every attestation in order. */
export function verifyArtifactShareChain(
  attestations: readonly unknown[],
  opts: { readonly secret?: string } = {}
): ArtifactShareChainResult {
  if (!Array.isArray(attestations)) {
    throw new DeliverableError("invalid_request", "verifyArtifactShareChain requires an array of attestations.");
  }
  const violations: ArtifactShareChainViolation[] = [];
  const seen = new Set<string>();
  let previous = OMEGA_ARTIFACT_ATTESTATION_GENESIS;
  attestations.forEach((entry, index) => {
    const add = (code: ArtifactShareChainViolationCode, detail: string) => violations.push({ code, index, detail });
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || typeof (entry as { hash?: unknown }).hash !== "string") {
      add("malformed", "entry is not an attestation with a hash.");
      return;
    }
    const { hash, signature, ...body } = entry as Record<string, unknown> & { hash: string };
    if (hashCanonical(body) !== hash) add("attestation_hash_mismatch", "the sealed hash does not cover the body.");
    if (body.previousHash !== previous) add("chain_link_mismatch", "previousHash does not name the entry before it.");
    if (body.sequence !== index) add("chain_sequence_mismatch", `sequence ${String(body.sequence)} at position ${index}.`);
    if (typeof body.shareId === "string") {
      if (seen.has(body.shareId)) add("duplicate_share_id", `share id ${body.shareId} appears twice.`);
      seen.add(body.shareId);
    }
    if (opts.secret !== undefined && !(typeof signature === "string" && signaturesEqual(signature, expectedAttestationSignature(opts.secret, hash)))) {
      add("signature_mismatch", "signature is absent or not Omega's.");
    }
    previous = hash;
  });
  return { ok: violations.length === 0, length: attestations.length, violations };
}
