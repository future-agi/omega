import { createHash } from "node:crypto";

const capturedRegExpTest = RegExp.prototype.test;
const DECIMAL_UINT_PATTERN = /^\d+$/u;
export const MAX_CANONICAL_DEPTH = 32;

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
 * Locale-independent UTF-16 code-unit comparator for deterministic hashing and ordering.
 */
export function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Parse a non-negative BigInt from either a bigint or a strict decimal string (e.g. JSON wire).
 * Returns undefined for negative values, floats, or malformed strings.
 */
export function parseNonNegativeBigInt(raw: unknown): bigint | undefined {
  if (typeof raw === "bigint") {
    return raw >= 0n ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || !regExpTest(DECIMAL_UINT_PATTERN, trimmed)) {
      return undefined;
    }
    try {
      return BigInt(trimmed);
    } catch {
      return undefined;
    }
  }
  return undefined;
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
 * Enforces a strict recursion depth bound to prevent stack-overflow DoS on untrusted input.
 */
export function canonicalizeForHash(value: unknown, depth = 0): unknown {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error(`canonicalization depth limit exceeded (max ${MAX_CANONICAL_DEPTH})`);
  }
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
    return value.map((item) => canonicalizeForHash(item, depth + 1));
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([k, v]) => [String(k), canonicalizeForHash(v, depth + 1)] as const)
      .sort(([a], [b]) => codeUnitCompare(a, b));
    const tagged = Object.create(null) as Record<string, unknown>;
    tagged.__map__ = entries;
    return tagged;
  }
  if (value instanceof Set) {
    const items = [...value.values()].map((item) => canonicalizeForHash(item, depth + 1));
    const tagged = Object.create(null) as Record<string, unknown>;
    tagged.__set__ = items;
    return tagged;
  }
  if (typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    const keys = Object.keys(value as Record<string, unknown>).sort(codeUnitCompare);
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const raw = (value as Record<string, unknown>)[key];
      if (raw !== undefined) {
        out[key] = canonicalizeForHash(raw, depth + 1);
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
