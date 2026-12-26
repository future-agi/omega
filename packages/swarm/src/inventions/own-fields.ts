import { createHash } from "node:crypto";

const capturedRegExpTest = RegExp.prototype.test;

/**
 * Own-property existence guard immune to Object.prototype pollution.
 */
export function hasOwn(target: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * Captured RegExp.prototype.test call immune to runtime RegExp.prototype tampering.
 */
export function regExpTest(pattern: RegExp, text: string): boolean {
  return Reflect.apply(capturedRegExpTest, pattern, [text]);
}

/**
 * Read a single own property off a potentially untrusted object without consulting prototypes.
 */
export function ownField<T extends object, K extends keyof T>(
  target: T | null | undefined,
  key: K,
): T[K] | undefined {
  if (target === null || target === undefined || typeof target !== "object") {
    return undefined;
  }
  return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
}

/**
 * Shallow null-prototype copy containing only own enumerable properties.
 */
export function ownCopy<T extends object>(target: T): T {
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(target)) {
    if (Object.prototype.hasOwnProperty.call(target, key)) {
      copy[key] = (target as Record<string, unknown>)[key];
    }
  }
  return copy as T;
}

/**
 * Recursively canonicalize a value into a deterministic, null-prototype structure for hashing.
 * BigInt values are tagged explicitly so micro-USD amounts serialize cleanly without loss.
 */
export function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    const tagged = Object.create(null) as Record<string, unknown>;
    tagged.__bigint__ = value.toString();
    return tagged;
  }
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForHash(item));
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([k, v]) => [String(k), canonicalizeForHash(v)] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    const tagged = Object.create(null) as Record<string, unknown>;
    tagged.__map__ = entries;
    return tagged;
  }
  if (value instanceof Set) {
    const items = [...value.values()].map((item) => canonicalizeForHash(item));
    const tagged = Object.create(null) as Record<string, unknown>;
    tagged.__set__ = items;
    return tagged;
  }
  if (typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const raw = (value as Record<string, unknown>)[key];
      if (raw !== undefined) {
        out[key] = canonicalizeForHash(raw);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Deterministic SHA-256 hex digest over any canonicalizable structure.
 */
export function sha256Hex(value: unknown): string {
  const serialized = JSON.stringify(canonicalizeForHash(value));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}
