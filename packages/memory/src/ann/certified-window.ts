import { types as nodeTypes } from "node:util";

/**
 * Pure helpers for the proven vector window.
 *
 * A vector source may return the vectors of only part of the admitted set and state, in
 * `unreturnedCosineBound`, that every admitted id it left out has a cosine to the query at or below that
 * bound. The store's ranking law is additive, and a record without a vector loses its semantic term, so a
 * bounded set is equal to the full pass only when no left-out record can enter the served window. These
 * helpers decide that. Nothing here reads the store; the scorer feeds them numbers.
 *
 * Every property is read as an own data property, never through the prototype chain.
 */

/** Own caller `retrieval` keys that leave every stage between the score sort and the final slice the identity. */
export const MEMORY_CERTIFIED_WINDOW_RETRIEVAL_KEYS: readonly string[] = Object.freeze([
  "mode",
  "strategy",
  "minScore",
  "includeDiagnostics",
  "rankResolution"
]);

const ALLOWED = new Set<string>(MEMORY_CERTIFIED_WINDOW_RETRIEVAL_KEYS);

/**
 * True when the caller's `retrieval` object is a plain object that is not a Proxy (prototype `Object.prototype` or `null`), every own key
 * is on the allowlist, and `mode` is not `exact`. Default-deny: any other own key (enumerable or not, string or
 * symbol) declines, and so does any other prototype, because the scorer reads stage switches through the prototype
 * chain when `strategy` is `off`, so an inherited switch would change the ranking the proof certifies.
 */
export function memoryRetrievalAllowsCertifiedWindow(retrieval: unknown): boolean {
  if (retrieval === undefined || retrieval === null) {
    return true;
  }
  if (typeof retrieval !== "object" || nodeTypes.isProxy(retrieval)) {
    return false; // a Proxy answers the scorer's reads through its traps, which no own-key check can see
  }
  const prototype = Object.getPrototypeOf(retrieval);
  if (prototype !== null && prototype !== Object.prototype) {
    return false;
  }
  for (const key of Reflect.ownKeys(retrieval)) {
    if (typeof key !== "string" || !ALLOWED.has(key)) {
      return false;
    }
  }
  const descriptor = Object.getOwnPropertyDescriptor(retrieval, "mode");
  return descriptor === undefined || (Object.hasOwn(descriptor, "value") && descriptor.value !== "exact");
}

/** The out-parameter the scorer fills: `proven` is true only when every condition of the proof held. */
export interface MemoryCertifiedWindowReport {
  proven?: boolean;
}

const MARGIN = 1e-9;

/** `ub` plus a relative margin, so a float rounding difference cannot turn a tie into a proof. */
export function memoryCertifiedMargin(upperBound: number): number {
  return upperBound > 0 ? upperBound + MARGIN * (1 + upperBound) : upperBound;
}

/**
 * The full-scan upper bound of a record the source did not return a vector for, or `undefined` when its score is
 * already exact.
 *
 * `combinedScore` is the record's score without the semantic term; `lexicalScore` is its lexical score alone.
 * The semantic term is `weight * cosine` (cosine clamped at 0). When the bound allows no positive term (a weight at
 * or below 0, or a bound at or below 0) the store adds nothing for the record, so `combinedScore` is its full-scan
 * score. A weight that is not finite (NaN, Infinity or -Infinity), or a NaN bound or term, has no such score: the
 * full scan scores the record NaN or without bound, so the result is `Infinity`, which the window proof cannot pass.
 * Otherwise the readmission decay is added when the lexical score is 0, and may be negative, so it is clamped.
 */
export function memoryLeftOutUpperBound(
  combinedScore: number,
  lexicalScore: number,
  weight: number,
  bound: number,
  decay: () => number
): number | undefined {
  if (!Number.isFinite(weight) || Number.isNaN(bound) || Number.isNaN(combinedScore) || Number.isNaN(lexicalScore)) {
    return Number.POSITIVE_INFINITY; // a non-finite term: the full scan scores the record by rules this proof cannot bound
  }
  const semantic = weight * Math.max(0, bound);
  if (Number.isNaN(semantic)) {
    return Number.POSITIVE_INFINITY; // Infinity * 0
  }
  if (!(semantic > 0)) {
    return undefined;
  }
  const readmission = lexicalScore > 0 ? 0 : Math.max(0, decay());
  const upper = combinedScore + semantic + readmission;
  return Number.isNaN(upper) ? Number.POSITIVE_INFINITY : upper;
}

export interface MemoryCertifiedWindowInput {
  /** Every stage between the sort and the final slice was the identity, and no excluded option or leg was set. */
  readonly stagesAreIdentity: boolean;
  /** The first `limit` rows, in served order. */
  readonly window: readonly { readonly score: number; readonly hasVector: boolean }[];
  /** The window size the caller asked for. */
  readonly limit: number;
  /** Number of scored rows before the slice. */
  readonly rows: number;
  /** The largest upper bound over admitted records without a vector, or undefined when none has an inexact score. */
  readonly maxLeftOutUpperBound: number | undefined;
  /** The caller's `minScore` (0 when unset). */
  readonly minScore: number;
  /** A caller-bound query (first-person pair recall) re-plans from scores. */
  readonly boundCaller?: unknown;
}

/** True only when the bounded set provably serves the same window as the full scan. */
export function memoryCertifiedWindowProven(input: MemoryCertifiedWindowInput): boolean {
  if (!input.stagesAreIdentity || input.boundCaller !== undefined) {
    return false;
  }
  const bound = input.maxLeftOutUpperBound;
  if (bound === undefined) {
    return true; // every admitted record has a vector: nothing was left out
  }
  if (Number.isNaN(bound)) {
    return false;
  }
  const limit = input.limit;
  if (!Number.isFinite(limit) || limit < 1) {
    return false;
  }
  const rows = Math.min(limit, input.window.length);
  for (let index = 0; index < rows; index += 1) {
    if (input.window[index]!.hasVector !== true) {
      return false;
    }
  }
  const margined = memoryCertifiedMargin(bound);
  if (input.rows >= limit) {
    const edge = input.window[limit - 1];
    return edge !== undefined && margined < edge.score;
  }
  // Fewer rows than the window: no left-out record may pass admission at its bound.
  return !(margined > input.minScore || (input.minScore === 0 && margined > 0));
}
