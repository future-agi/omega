/**
 * lineage-dag.ts — the merge-able, tamper-evident LINEAGE (Phase 8).
 *
 * RSI lineage is not a chain — it's a DAG: a node may descend from ONE parent (a mutation / self-improve step)
 * or from TWO (a recombination that merged two lineages, kept only because it beat both — see recombination.ts).
 * Every node carries a HASH over its content + its parents' hashes (a Merkle-style chain, Merkle 1979): editing
 * any node's content or re-pointing a parent changes that hash, so `verify()` detects tampering of history. This
 * is the auditable evolutionary record the owner asked for ("ledger + lineage", with MERGING).
 *
 * The hash is injectable (default: a fast deterministic FNV-1a; swap in SHA-256 for cryptographic strength). No
 * task knowledge; callers add nodes as they adopt mutations / recombinations.
 */

import type { JsonObject } from "./types.js";

export type LineageKind = "genesis" | "mutation" | "recombination" | "merge-n";

export interface LineageNodeInput {
  readonly id: string;
  /** 0 = genesis, 1 = mutation, 2 = recombination (a two-parent merge), >2 = n-way merge. */
  readonly parents: readonly string[];
  readonly fitness: number;
  readonly summary?: string;
  readonly meta?: JsonObject;
}

export interface LineageNode extends LineageNodeInput {
  readonly kind: LineageKind;
  /** Tamper-evidence: hash(content · sorted parent hashes). */
  readonly hash: string;
}

export interface LineageDag {
  /** Adopt a node (mutation or recombination). Throws if a referenced parent is unknown. */
  add(node: LineageNodeInput): LineageNode;
  get(id: string): LineageNode | undefined;
  /** All transitive ancestors of `id`, nearest first. */
  ancestors(id: string): LineageNode[];
  /** The two-parent recombination (merge) nodes — the crossings in the lineage. */
  mergeNodes(): LineageNode[];
  /** Recompute every node's hash from its (current) content + parent hashes; report any that no longer match. */
  verify(): { readonly ok: boolean; readonly tampered: readonly string[] };
  /** Live node list (insertion order). */
  nodes(): readonly LineageNode[];
}

export interface CreateLineageDagOptions {
  readonly hash?: (input: string) => string;
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function kindOf(parentCount: number): LineageKind {
  if (parentCount === 0) return "genesis";
  if (parentCount === 1) return "mutation";
  if (parentCount === 2) return "recombination";
  return "merge-n";
}

export function createLineageDag(options: CreateLineageDagOptions = {}): LineageDag {
  const hash = options.hash ?? fnv1a;
  const order: LineageNode[] = [];
  const byId = new Map<string, LineageNode>();

  const contentString = (n: LineageNodeInput): string =>
    JSON.stringify({ id: n.id, parents: [...n.parents], fitness: n.fitness, summary: n.summary ?? null, meta: n.meta ?? null });

  const hashOf = (n: LineageNodeInput, parentHashes: readonly string[]): string =>
    hash(`${contentString(n)}|${[...parentHashes].sort().join(",")}`);

  return {
    add(input) {
      if (byId.has(input.id)) throw new Error(`lineage: duplicate node id '${input.id}'`);
      const parentHashes: string[] = [];
      for (const pid of input.parents) {
        const parent = byId.get(pid);
        if (parent === undefined) throw new Error(`lineage: node '${input.id}' references unknown parent '${pid}'`);
        parentHashes.push(parent.hash);
      }
      const node: LineageNode = { ...input, kind: kindOf(input.parents.length), hash: hashOf(input, parentHashes) };
      order.push(node);
      byId.set(node.id, node);
      return node;
    },
    get(id) {
      return byId.get(id);
    },
    ancestors(id) {
      const out: LineageNode[] = [];
      const seen = new Set<string>();
      let frontier = byId.get(id)?.parents ?? [];
      while (frontier.length > 0) {
        const nextFrontier: string[] = [];
        for (const pid of frontier) {
          if (seen.has(pid)) continue;
          seen.add(pid);
          const p = byId.get(pid);
          if (p !== undefined) {
            out.push(p);
            nextFrontier.push(...p.parents);
          }
        }
        frontier = nextFrontier;
      }
      return out;
    },
    mergeNodes() {
      return order.filter((n) => n.parents.length >= 2);
    },
    verify() {
      const tampered: string[] = [];
      for (const n of order) {
        const parentHashes = n.parents.map((pid) => byId.get(pid)?.hash ?? "<missing>");
        if (hashOf(n, parentHashes) !== n.hash) tampered.push(n.id);
      }
      return { ok: tampered.length === 0, tampered };
    },
    nodes() {
      return order;
    },
  };
}
