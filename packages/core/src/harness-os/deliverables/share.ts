/**
 * @module harness-os/deliverables/share
 *
 * The VERIFIABLE SHARE primitives for the deliverable artifact plane — the offline-verifiable wedge. A hosted
 * recording proves nothing once it leaves the host; a shared Omega deliverable carries its own proof. Two
 * layers, both third-party-checkable with NO network and NO store:
 *
 *  1. CONTENT-ADDRESS proof (the core wedge). A deliverable's `id` IS `sha256-<hex>` of the canonical
 *     `{kind, spec}` bytes (see {@link canonicalizeDoc}). {@link computeDeliverableId} recomputes that id from
 *     the shared `{kind, spec}` — so anyone holding a shared receipt can re-hash the spec and confirm it is the
 *     EXACT artifact the id names. A single edited cell changes the hash → the check fails. No secret needed.
 *
 *  2. ATTESTATION proof (provenance). {@link buildArtifactShareAttestation} mints a hash-CHAINED,
 *     HMAC-signed record of the share event, reusing the one house canonical-hash discipline
 *     (`../memory/hash-chain.ts`) exactly like the audit ledger. Its `hash` seals its own body (tamper-evident);
 *     its `previousHash` links it into the share ledger's chain; its `signature` (HMAC over the hash) proves
 *     OMEGA minted it. The chain integrity + content-address are verifiable offline; the signature additionally
 *     with the server secret.
 *
 * {@link verifyArtifactShareReceipt} is the matching OFFLINE verifier: it recomputes the content-address,
 * re-seals the attestation, cross-checks the two agree on the artifact id, and (when a secret is supplied)
 * re-derives the signature — reporting each mismatch as a typed violation (never thrown for a bad receipt;
 * a tampered receipt is a normal verification OUTCOME, `ok:false`).
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { hashCanonical } from "../../harness-os-memory-event-log.js";
import { canonicalizeDoc } from "./store.js";
import { DeliverableError } from "./errors.js";
import { isDeliverableKind, type DeliverableKind } from "./types.js";

/** Protocol tag on the outer verifiable share receipt (versioned from day one). */
export const OMEGA_ARTIFACT_SHARE_PROTOCOL = "omega-artifact-share/v1" as const;
/** Protocol tag on the inner hash-chained attestation. */
export const OMEGA_ARTIFACT_ATTESTATION_PROTOCOL = "omega-artifact-attestation/v1" as const;
/** The genesis `previousHash` anchor for a share attestation chain (domain-separated). */
export const OMEGA_ARTIFACT_ATTESTATION_GENESIS = sha256Hex(`${OMEGA_ARTIFACT_ATTESTATION_PROTOCOL}:genesis`);

/** The `sha256-<64 hex>` deliverable id shape. */
const DELIVERABLE_ID_PATTERN = /^sha256-[0-9a-f]{64}$/;

/**
 * Recompute a deliverable's content-address from its `{kind, spec}` — the SAME derivation the store uses
 * (`sha256-` + sha256 of the canonical, key-order-independent `{kind, spec}` bytes). This is the offline
 * proof that a shared spec is the exact artifact its id names; a mismatch means the spec was altered.
 */
export function computeDeliverableId(kind: DeliverableKind, spec: unknown): string {
  const canonical = canonicalizeDoc(kind, spec);
  return `sha256-${sha256Hex(Buffer.from(canonical, "utf8"))}`;
}

// ── Attestation ─────────────────────────────────────────────────────────────────────

/** A hash-chained, optionally HMAC-signed record that Omega shared a specific artifact at a specific time. */
export interface ArtifactShareAttestation {
  readonly protocol: typeof OMEGA_ARTIFACT_ATTESTATION_PROTOCOL;
  /** A unique id for THIS share event (not the artifact id). */
  readonly shareId: string;
  /** The content-address of the shared artifact (`sha256-<hex>`). */
  readonly artifactId: string;
  readonly kind: DeliverableKind;
  readonly title: string;
  readonly sharedAt: string;
  readonly expiresAt: string;
  /** Position of this attestation in the share ledger chain (0 = genesis). */
  readonly sequence: number;
  /** The `hash` of the previous attestation, or the genesis anchor for the first. */
  readonly previousHash: string;
  /** sha256 over the canonical body (every field EXCEPT `hash` + `signature`) — tamper-evident self-seal. */
  readonly hash: string;
  /** HMAC(secret, hash) — proves Omega minted it. Absent when no signing secret is configured. */
  readonly signature?: string;
}

/** Inputs to {@link buildArtifactShareAttestation}. */
export interface BuildArtifactShareAttestationInput {
  readonly shareId: string;
  readonly artifactId: string;
  readonly kind: DeliverableKind;
  readonly title: string;
  readonly sharedAt: string;
  readonly expiresAt: string;
  readonly sequence: number;
  readonly previousHash: string;
  /** When present, the attestation carries an HMAC signature over its hash. */
  readonly secret?: string;
}

/** Build a sealed (and, when a secret is given, signed) share attestation. */
export function buildArtifactShareAttestation(input: BuildArtifactShareAttestationInput): ArtifactShareAttestation {
  const body = {
    protocol: OMEGA_ARTIFACT_ATTESTATION_PROTOCOL,
    shareId: input.shareId,
    artifactId: input.artifactId,
    kind: input.kind,
    title: input.title,
    sharedAt: input.sharedAt,
    expiresAt: input.expiresAt,
    sequence: input.sequence,
    previousHash: input.previousHash
  } satisfies Omit<ArtifactShareAttestation, "hash" | "signature">;
  const hash = hashCanonical(body);
  return {
    ...body,
    hash,
    ...(input.secret !== undefined ? { signature: signHash(input.secret, hash) } : {})
  };
}

// ── Verifiable share receipt ──────────────────────────────────────────────────────────

/** The content-address verification block — carries the server-recomputed id so a reader sees the claim. */
export interface ArtifactShareVerification {
  readonly algorithm: "sha256";
  /** The id recomputed from `{kind, spec}` at share time (equals `artifact.id` for an authentic artifact). */
  readonly recomputedId: string;
  /** Whether `recomputedId === artifact.id` (the offline wedge). */
  readonly contentAddressVerified: boolean;
  /** Human note describing the canonicalization, so an offline verifier knows the exact rule. */
  readonly canonicalization: string;
}

/** The shared artifact payload (its content-addressed identity + the bytes needed to render + re-verify). */
export interface ArtifactSharePayload {
  readonly id: string;
  readonly kind: DeliverableKind;
  readonly title: string;
  /** The kind-specific spec — the bytes an offline verifier re-hashes to `id`. */
  readonly spec: unknown;
  /** The self-contained rendered HTML, for a public viewer (NOT part of the content-address). */
  readonly html?: string;
  readonly meta?: Record<string, unknown>;
}

/** The portable, offline-verifiable share receipt returned by the public share link. */
export interface ArtifactShareReceipt {
  readonly protocol: typeof OMEGA_ARTIFACT_SHARE_PROTOCOL;
  readonly sharedAt: string;
  readonly expiresAt: string;
  readonly artifact: ArtifactSharePayload;
  readonly verification: ArtifactShareVerification;
  readonly attestation: ArtifactShareAttestation;
}

/** Inputs to {@link buildArtifactShareReceipt}. */
export interface BuildArtifactShareReceiptInput {
  readonly artifact: ArtifactSharePayload;
  readonly attestation: ArtifactShareAttestation;
  readonly sharedAt: string;
  readonly expiresAt: string;
}

/** Assemble a verifiable share receipt: recompute the content-address + bind the attestation. */
export function buildArtifactShareReceipt(input: BuildArtifactShareReceiptInput): ArtifactShareReceipt {
  const recomputedId = computeDeliverableId(input.artifact.kind, input.artifact.spec);
  return {
    protocol: OMEGA_ARTIFACT_SHARE_PROTOCOL,
    sharedAt: input.sharedAt,
    expiresAt: input.expiresAt,
    artifact: input.artifact,
    verification: {
      algorithm: "sha256",
      recomputedId,
      contentAddressVerified: recomputedId === input.artifact.id,
      canonicalization: "sha256 of key-sorted JSON { kind, spec } (2-space)"
    },
    attestation: input.attestation
  };
}

// ── Offline verification ────────────────────────────────────────────────────────────

/** A single share-receipt verification failure. */
export type ArtifactShareViolationCode =
  | "malformed" // not a share-receipt-shaped object
  | "content_address_mismatch" // the spec does NOT hash to the declared artifact id (tampered spec)
  | "verification_claim_mismatch" // the receipt's declared recomputedId disagrees with the recomputed one
  | "attestation_hash_mismatch" // the attestation's sealed hash does not cover its body (tampered attestation)
  | "attestation_artifact_mismatch" // the attestation names a different artifact than the payload
  | "signature_mismatch" // (secret supplied) the attestation signature is not Omega's
  | "lifetime_mismatch" // the receipt's outer sharedAt/expiresAt disagree with the sealed attestation
  | "expired" // (clock supplied) the sealed expiry has passed
  | "revoked"; // (revocation list supplied) the share id was revoked

/** One violation with a machine code + human detail. */
export interface ArtifactShareViolation {
  readonly code: ArtifactShareViolationCode;
  readonly detail: string;
}

/** The result of {@link verifyArtifactShareReceipt}: `ok` iff there are zero violations. */
export interface ArtifactShareVerificationResult {
  readonly ok: boolean;
  readonly contentAddressVerified: boolean;
  readonly attestationVerified: boolean;
  /** Present only when a secret was supplied to verify the signature. */
  readonly signatureVerified?: boolean;
  readonly violations: readonly ArtifactShareViolation[];
}

/** Options for {@link verifyArtifactShareReceipt}. */
export interface ArtifactShareVerifyOptions {
  /** The server secret; when given, the attestation signature is re-derived and checked. */
  readonly secret?: string;
  /**
   * The clock to judge expiry against (epoch ms, a Date, or an ISO string). Omitted = expiry is not checked, so
   * the plain offline check stays clock-free. A share is expired AT its sealed `expiresAt`, not after it.
   */
  readonly now?: number | Date | string;
  /** Share ids the owner has revoked (the revocation list is the only non-offline input). */
  readonly revokedShareIds?: Iterable<string>;
}

/**
 * Verify a share receipt OFFLINE (no network, no store). Recomputes the content-address from `{kind, spec}`
 * and checks it against the declared artifact id + the receipt's own claim, re-seals the attestation hash,
 * cross-checks the attestation names the same artifact, and — when `secret` is given — re-derives the
 * signature. A tamper is a reported violation (never thrown); only a structurally non-share object throws.
 *
 * @throws {DeliverableError} `invalid_request` when `receipt` is not an omega-artifact-share/v1 object.
 */
export function verifyArtifactShareReceipt(
  receipt: unknown,
  opts: ArtifactShareVerifyOptions = {}
): ArtifactShareVerificationResult {
  if (!isRecord(receipt) || receipt.protocol !== OMEGA_ARTIFACT_SHARE_PROTOCOL) {
    throw new DeliverableError("invalid_request", "verifyArtifactShareReceipt requires an omega-artifact-share/v1 receipt.");
  }
  const violations: ArtifactShareViolation[] = [];
  const artifact = isRecord(receipt.artifact) ? receipt.artifact : undefined;
  const verification = isRecord(receipt.verification) ? receipt.verification : undefined;
  const attestation = isRecord(receipt.attestation) ? receipt.attestation : undefined;

  // 1. Content-address: re-hash {kind, spec} → must equal the declared artifact id.
  let contentAddressVerified = false;
  if (artifact === undefined || !isDeliverableKind(artifact.kind) || typeof artifact.id !== "string") {
    violations.push({ code: "malformed", detail: "receipt.artifact must carry a valid kind + id." });
  } else {
    const recomputedId = computeDeliverableId(artifact.kind, artifact.spec);
    contentAddressVerified = recomputedId === artifact.id;
    if (!contentAddressVerified) {
      violations.push({
        code: "content_address_mismatch",
        detail: `spec hashes to ${recomputedId} but the receipt claims ${String(artifact.id)} (spec was modified).`
      });
    }
    // The receipt's OWN claim about the recomputed id must not lie either.
    if (verification !== undefined && typeof verification.recomputedId === "string" && verification.recomputedId !== recomputedId) {
      violations.push({
        code: "verification_claim_mismatch",
        detail: `receipt claims recomputedId ${verification.recomputedId} but the spec recomputes to ${recomputedId}.`
      });
    }
  }

  // 2. Attestation: re-seal its body hash, and cross-check it names the same artifact.
  let attestationVerified = false;
  let signatureVerified: boolean | undefined;
  if (attestation === undefined || typeof attestation.hash !== "string") {
    violations.push({ code: "malformed", detail: "receipt.attestation must carry a hash." });
  } else {
    const { hash, signature, ...body } = attestation as ArtifactShareAttestation & Record<string, unknown>;
    void signature;
    const resealed = hashCanonical(body);
    attestationVerified = resealed === hash;
    if (!attestationVerified) {
      violations.push({ code: "attestation_hash_mismatch", detail: `attestation hash ${String(hash)} != resealed ${resealed}.` });
    }
    if (artifact !== undefined && attestation.artifactId !== artifact.id) {
      violations.push({
        code: "attestation_artifact_mismatch",
        detail: `attestation names ${String(attestation.artifactId)} but the payload is ${String(artifact.id)}.`
      });
    }
    checkLifetime(receipt, attestation, opts, violations);
    if (opts.secret !== undefined) {
      const expected = signHash(opts.secret, typeof hash === "string" ? hash : "");
      signatureVerified = typeof attestation.signature === "string" && timingSafeStrEqual(attestation.signature, expected);
      if (!signatureVerified) {
        violations.push({ code: "signature_mismatch", detail: "attestation signature is not Omega's (bad or absent)." });
      }
    }
  }

  return {
    ok: violations.length === 0,
    contentAddressVerified,
    attestationVerified,
    ...(signatureVerified !== undefined ? { signatureVerified } : {}),
    violations
  };
}

/** The sealed lifetime is the source of truth: the outer fields must match it, and `now` / revocation apply to it. */
function checkLifetime(
  receipt: Record<string, unknown>,
  attestation: Record<string, unknown>,
  opts: ArtifactShareVerifyOptions,
  violations: ArtifactShareViolation[]
): void {
  for (const field of ["sharedAt", "expiresAt"] as const) {
    if (receipt[field] !== attestation[field]) {
      violations.push({
        code: "lifetime_mismatch",
        detail: `receipt.${field} ${String(receipt[field])} != sealed attestation.${field} ${String(attestation[field])}.`
      });
    }
  }
  if (opts.now !== undefined) {
    const nowMs = opts.now instanceof Date ? opts.now.getTime() : typeof opts.now === "number" ? opts.now : Date.parse(opts.now);
    if (!Number.isFinite(nowMs)) {
      throw new DeliverableError("invalid_request", "verifyArtifactShareReceipt: `now` is not a valid time.");
    }
    const expiresMs = typeof attestation.expiresAt === "string" ? Date.parse(attestation.expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresMs)) {
      violations.push({ code: "malformed", detail: "attestation.expiresAt is not a date, so expiry cannot be judged." });
    } else if (nowMs >= expiresMs) {
      violations.push({ code: "expired", detail: `the share expired at ${String(attestation.expiresAt)}.` });
    }
  }
  if (opts.revokedShareIds !== undefined && typeof attestation.shareId === "string") {
    for (const revoked of opts.revokedShareIds) {
      if (revoked === attestation.shareId) {
        violations.push({ code: "revoked", detail: `share ${attestation.shareId} was revoked.` });
        break;
      }
    }
  }
}

/** Re-derive the HMAC an attestation hash must carry under `secret` (for the chain verifier). */
export function expectedAttestationSignature(secret: string, hash: string): string {
  return signHash(secret, hash);
}

/** Whether two strings are equal in constant time (for signature checks). */
export function signaturesEqual(a: string, b: string): boolean {
  return timingSafeStrEqual(a, b);
}

/** Whether a string is a well-formed `sha256-<64 hex>` deliverable id. */
export function isDeliverableId(value: string): boolean {
  return DELIVERABLE_ID_PATTERN.test(value);
}

// ── helpers ──────────────────────────────────────────────────────────────────────────

function signHash(secret: string, hash: string): string {
  return createHmac("sha256", secret).update(`${OMEGA_ARTIFACT_ATTESTATION_PROTOCOL}:${hash}`).digest("hex");
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
