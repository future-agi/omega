import { createHash, randomUUID } from "node:crypto";

/**
 * Create an opaque identifier with a human-readable, protocol-stable prefix.
 *
 * The UUID is the uniqueness boundary. Callers must not replace it with a
 * clock or process-local pseudo-random suffix: those collide when many CLI
 * processes create records in the same millisecond.
 */
export function createPrefixedIdentifier(prefix: string): string {
  return `${prefix}-${createIdentifierSuffix()}`;
}

/** Create a UUID suffix for an existing human-readable identifier prefix. */
export function createIdentifierSuffix(): string {
  return randomUUID();
}

/**
 * Keep an identifier's readable prefix while guaranteeing a bounded total length.
 * The UUID stays intact at the end so truncation cannot erase the uniqueness boundary.
 */
export function createBoundedPrefixedIdentifier(prefix: string, maxLength: number): string {
  const suffix = createIdentifierSuffix();
  const separator = "-";
  if (!Number.isSafeInteger(maxLength) || maxLength <= separator.length + suffix.length) {
    throw new RangeError("maxLength must leave room for a UUID suffix and separator");
  }
  const prefixLength = maxLength - separator.length - suffix.length;
  return `${prefix.slice(0, prefixLength)}${separator}${suffix}`;
}

/** Bound a caller-provided identifier without losing deterministic distinction between long values. */
export function boundIdentifier(value: string, maxLength: number): string {
  if (!Number.isSafeInteger(maxLength) || maxLength < 14) {
    throw new RangeError("maxLength must leave room for a readable prefix and digest");
  }
  if (value.length <= maxLength) {
    return value;
  }
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `${value.slice(0, maxLength - digest.length - 1)}-${digest}`;
}
