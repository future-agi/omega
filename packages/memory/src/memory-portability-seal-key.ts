/**
 * The optional KEYED seal of a portable memory bundle.
 *
 * The bundle's own seal is an unkeyed hash chain: anyone holding the records can edit one and recompute
 * every hash, and the result verifies. A keyed seal closes that for whoever holds the key: an
 * HMAC-SHA256 over `seal.bundleHash`, which a carrier without the key cannot recompute after an edit.
 * It is symmetric — the verifier needs the same key — so it proves "sealed by a key holder", not who.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** A secret for the keyed seal: a string (UTF-8) or raw bytes. */
export type PortableMemorySealKey = string | Uint8Array;

/** HMAC-SHA256 over the bundle hash, with an optional unchecked key label; does not encrypt bundle contents. */
export interface PortableMemoryKeyedSeal {
  readonly algorithm: "hmac-sha256";
  /** A label for the key, so a verifier can pick the right one. Not secret, and not checked. */
  readonly keyId?: string;
  /** Hex HMAC-SHA256 of `seal.bundleHash`. */
  readonly mac: string;
}

function macOf(bundleHash: string, key: PortableMemorySealKey): string {
  if (key.length === 0) {
    throw new Error("A portable memory seal key must not be empty.");
  }
  return createHmac("sha256", key).update(bundleHash, "utf8").digest("hex");
}

/** Compute a hex HMAC-SHA256 over the supplied bundle-hash string; reject an empty key.
 * Neither validates the hash nor authenticates the optional keyId label. */
export function createPortableMemoryKeyedSeal(
  bundleHash: string,
  key: PortableMemorySealKey,
  keyId?: string
): PortableMemoryKeyedSeal {
  return { algorithm: "hmac-sha256", ...(keyId !== undefined ? { keyId } : {}), mac: macOf(bundleHash, key) };
}

/** `missing` when the bundle carries no keyed seal, `mismatch` when it does not verify under `key`. */
export function checkPortableMemoryKeyedSeal(
  bundleHash: string,
  keyed: unknown,
  key: PortableMemorySealKey
): "ok" | "missing" | "mismatch" {
  if (keyed === undefined) return "missing";
  if (keyed === null || typeof keyed !== "object" || Array.isArray(keyed)) return "mismatch";
  const candidate = keyed as Partial<PortableMemoryKeyedSeal>;
  if (candidate.algorithm !== "hmac-sha256" || typeof candidate.mac !== "string" ||
    !/^[0-9a-f]{64}$/u.test(candidate.mac) ||
    (candidate.keyId !== undefined && typeof candidate.keyId !== "string")) return "mismatch";
  const expected = Buffer.from(macOf(bundleHash, key), "hex");
  const given = Buffer.from(candidate.mac, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected) ? "ok" : "mismatch";
}
