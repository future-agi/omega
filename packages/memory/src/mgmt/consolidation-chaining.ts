/**
 * A pure report on how tightly each consolidation cluster holds together. The greedy pass compares a group with a
 * cluster's first group only, so a cluster can hold members far from one another; this puts a number on it: the
 * lowest and mean pairwise cosine, how far the medoid sits from its farthest member, and per run the largest cluster,
 * how many clusters hold a pair below the threshold, and how many turns were consolidated. It reads embeddings only.
 */

import { cosineSimilarity } from "../embedding.js";

/** A cluster as member ids, or as an object whose `members` carry `id` (a consolidation cluster's own shape). */
export type ChainingCluster = readonly string[] | { readonly members: ReadonlyArray<{ readonly id: string; readonly content?: unknown }> };

/** How one cluster holds together; the cosine fields are `null` for a cluster of one. A member without an embedding counts cosine 0, unless its content is equal to the other member's, whatever the order of its keys (then 1). */
export interface ClusterChaining {
  readonly size: number;
  readonly minPairwiseCosine: number | null;
  readonly meanPairwiseCosine: number | null;
  /** The cosine from the medoid (highest mean cosine to the others, ties earliest) to its farthest member. */
  readonly medoidToFarthestCosine: number | null;
}

export interface ConsolidationChainingReport {
  readonly clusters: readonly ClusterChaining[];
  readonly maxClusterSize: number;
  /** Clusters whose lowest pairwise cosine is under `tau`. */
  readonly clustersBelowTau: number;
  /** Members of clusters of two or more: the turns a cycle would consolidate. */
  readonly turnsConsolidated: number;
  /** Clusters of three or more whose lowest pairwise cosine is under `tau`: members joined by a chain, not by closeness to each other. */
  readonly chainedClusters: number;
}

export function consolidationChainingReport(
  clusters: readonly ChainingCluster[], embeddingsById: ReadonlyMap<string, number[]>, tau: number
): ConsolidationChainingReport {
  const rows = clusters.map((cluster): ClusterChaining => {
    const members = Array.isArray(cluster) ? (cluster as readonly string[]).map((id) => ({ id, content: undefined as unknown })) : (cluster as { members: ReadonlyArray<{ id: string; content?: unknown }> }).members;
    const ids = members.map((member) => member.id);
    const contents = members.map((member) => (member.content === undefined ? undefined : canonicalJson(member.content)));
    const size = ids.length;
    if (size < 2) return { size, minPairwiseCosine: null, meanPairwiseCosine: null, medoidToFarthestCosine: null };
    const vectors = ids.map((id) => embeddingsById.get(id) ?? []);
    const cosine = (a: number, b: number) => (vectors[a]!.length === 0 || vectors[b]!.length === 0) && contents[a] !== undefined && contents[a] === contents[b]
      ? 1 : cosineSimilarity(vectors[a]!, vectors[b]!);
    let min = Number.POSITIVE_INFINITY;
    let total = 0;
    const rowSums = new Array<number>(size).fill(0);
    for (let a = 0; a < size; a += 1) {
      for (let b = a + 1; b < size; b += 1) {
        const value = cosine(a, b);
        min = Math.min(min, value); total += value; rowSums[a]! += value; rowSums[b]! += value;
      }
    }
    let medoid = 0;
    for (let index = 1; index < size; index += 1) if (rowSums[index]! > rowSums[medoid]!) medoid = index;
    let farthest = Number.POSITIVE_INFINITY;
    for (let index = 0; index < size; index += 1) if (index !== medoid) farthest = Math.min(farthest, cosine(medoid, index));
    return { size, minPairwiseCosine: min, meanPairwiseCosine: total / ((size * (size - 1)) / 2), medoidToFarthestCosine: farthest };
  });
  const below = (row: ClusterChaining) => row.minPairwiseCosine !== null && row.minPairwiseCosine < tau;
  return {
    clusters: rows,
    maxClusterSize: rows.reduce((most, row) => Math.max(most, row.size), 0),
    clustersBelowTau: rows.filter(below).length,
    turnsConsolidated: rows.reduce((sum, row) => sum + (row.size >= 2 ? row.size : 0), 0),
    chainedClusters: rows.filter((row) => row.size >= 3 && below(row)).length
  };
}

/**
 * JSON-like text with object keys sorted at every depth, so equal content compares equal whatever the order its keys
 * were written in. Built from own enumerable data properties only: no `toJSON` (own or inherited), getter or inherited
 * key is read, and only primitives reach JSON.stringify. A property whose value is undefined, a function or a symbol
 * is left out, and so is an accessor; an object with no own data keys (a Date, say) reads as `{}`.
 */
function canonicalJson(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (value === null || typeof value !== "object") return "null";
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      parts.push(descriptor !== undefined && Object.hasOwn(descriptor, "value") ? canonicalJson(descriptor.value) : "null");
    }
    return `[${parts.join(",")}]`;
  }
  for (const key of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) continue;
    const inner: unknown = descriptor.value;
    if (inner === undefined || typeof inner === "function" || typeof inner === "symbol") continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(inner)}`);
  }
  return `{${parts.join(",")}}`;
}
