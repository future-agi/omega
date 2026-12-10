/**
 * Evidence integrity: a sha256 digest of an evidence file's canonical JSON, recorded by the command or function
 * that produces the evidence and checked by the commands that read it back (`omega release create`,
 * `omega proof validate`, `omega framework status`).
 *
 * The digest sits in the file's top-level `integrity` field and covers every other field. It shows that a file
 * is the one its producer wrote: an edit made afterwards no longer matches. It is not a signature. Anyone who can
 * write the file can recompute the digest, or delete it, which turns the file into `unverified`; and nothing here
 * re-runs what produced the evidence.
 */
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import type { JsonObject } from "./types.js";

/** The one digest algorithm an `integrity` field takes. */
export const OMEGA_EVIDENCE_INTEGRITY_ALGORITHM = "sha256";

/** The `integrity` field of an evidence file: the algorithm and the lowercase hex digest. */
export interface OmegaEvidenceIntegrity {
  readonly algorithm: typeof OMEGA_EVIDENCE_INTEGRITY_ALGORITHM;
  readonly digest: string;
}

/**
 * What a check of an evidence file found: `verified` when its digest matches its content, `unverified` when
 * it records no digest (written by hand, or before digests), `mismatch` when the digest is malformed or does
 * not match, because the file changed after it was written.
 */
export type OmegaEvidenceIntegrityState = "verified" | "unverified" | "mismatch";

/** The result of `verifyOmegaEvidenceIntegrity`. */
export interface OmegaEvidenceIntegrityCheck {
  readonly state: OmegaEvidenceIntegrityState;
  /** The sha256 of the content, without its `integrity` field. Absent for a value that is not an object. */
  readonly digest?: string;
  /** The digest the file records, when it records one. */
  readonly recordedDigest?: string;
  /** One line that says what was found. */
  readonly summary: string;
}

/** JSON Schema for the `integrity` field. */
export const omegaEvidenceIntegritySchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["algorithm", "digest"],
  properties: {
    algorithm: { const: OMEGA_EVIDENCE_INTEGRITY_ALGORITHM },
    digest: { type: "string", pattern: "^[0-9a-f]{64}$" }
  }
};

/**
 * The sha256 of a value's canonical JSON, leaving out a top-level `integrity` field. The value is taken through
 * a JSON round trip first, so an object in memory and the same object read back from its file hash the same.
 *
 * @param value - Evidence as it is, or will be, written to a file.
 * @returns The lowercase hex digest.
 */
export function omegaEvidenceDigest(value: unknown): string {
  return sha256Hex(canonicalJson(withoutIntegrity(jsonRoundTrip(value))));
}

/**
 * Records the digest of an evidence object in its `integrity` field, replacing one it had. Call it last, on the
 * value that is written: any change after this call makes the file read as `mismatch`.
 *
 * @param value - An evidence object. A value that is not a plain object is returned as it is.
 * @returns A copy with `integrity` set.
 */
export function withOmegaEvidenceIntegrity<T>(value: T): T {
  if (!isRecord(value)) {
    return value;
  }
  const content = withoutIntegrity(value) as Record<string, unknown>;
  const integrity: OmegaEvidenceIntegrity = {
    algorithm: OMEGA_EVIDENCE_INTEGRITY_ALGORITHM,
    digest: omegaEvidenceDigest(content)
  };
  return { ...content, integrity } as T;
}

/**
 * Checks an evidence value, usually parsed from a file, against the digest it records.
 *
 * @param value - Any value.
 * @returns `verified`, `unverified` (no digest) or `mismatch` (malformed or different digest), with a summary.
 */
export function verifyOmegaEvidenceIntegrity(value: unknown): OmegaEvidenceIntegrityCheck {
  if (!isRecord(value)) {
    return { state: "unverified", summary: "unverified: not a JSON object, so no sha256 digest is recorded" };
  }
  const digest = omegaEvidenceDigest(value);
  const recorded = value.integrity;
  if (recorded === undefined || recorded === null) {
    return { state: "unverified", digest, summary: "unverified: no sha256 digest is recorded" };
  }
  if (!isRecord(recorded) || recorded.algorithm !== OMEGA_EVIDENCE_INTEGRITY_ALGORITHM || typeof recorded.digest !== "string") {
    return { state: "mismatch", digest, summary: "integrity mismatch: the integrity field is not { algorithm: \"sha256\", digest }" };
  }
  if (recorded.digest !== digest) {
    return {
      state: "mismatch",
      digest,
      recordedDigest: recorded.digest,
      summary: `integrity mismatch: the content's sha256 ${digest.slice(0, 12)} is not the recorded ${recorded.digest.slice(0, 12)}; the file changed after it was written`
    };
  }
  return { state: "verified", digest, recordedDigest: recorded.digest, summary: "verified: the sha256 digest matches the content" };
}

function jsonRoundTrip(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text === undefined ? null : JSON.parse(text) as unknown;
}

function withoutIntegrity(value: unknown): unknown {
  if (!isRecord(value) || !("integrity" in value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "integrity"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
