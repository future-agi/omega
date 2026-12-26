/**
 * Prototype-safe own-property reads and canonical hashing utilities for `@omega/swarm`.
 *
 * Ensures optional tenancy, scope, endpoint, credential, and option fields are never
 * satisfied through `Object.prototype` under prototype pollution.
 */

const capturedHasOwn = Object.hasOwn;

/** Read an own property from `value`, returning `undefined` if absent or inherited. */
export function ownField<T extends object, K extends keyof T>(
  value: T | null | undefined,
  key: K,
): T[K] | undefined {
  if (value === null || value === undefined || typeof value !== "object") {
    return undefined;
  }
  return capturedHasOwn(value, key) ? value[key] : undefined;
}

/** Shallow-copy own enumerable properties into a null-prototype object. */
export function ownCopy<T extends object>(value: T | null | undefined): T {
  const out = Object.create(null) as T;
  if (value === null || value === undefined || typeof value !== "object") {
    return out;
  }
  return Object.assign(out, value);
}

/**
 * Recursively canonicalize plain objects and arrays into null-prototype containers
 * with sorted keys for deterministic SHA-256 hashing and serialization.
 */
export function canonicalizeForHash(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") {
      return value.toString();
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out = Object.setPrototypeOf(new Array<unknown>(value.length), null) as unknown[];
    for (let i = 0; i < value.length; i += 1) {
      out[i] = canonicalizeForHash(value[i]);
    }
    return out;
  }
  const source = value as Record<string, unknown>;
  const keys = Object.keys(source).sort();
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const item = source[key];
    if (item !== undefined) {
      out[key] = canonicalizeForHash(item);
    }
  }
  return out;
}

/** Produce deterministic JSON text suitable for SHA-256 digests and tamper-evident sealing. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeForHash(value));
}
