/**
 * 18B filesystem-style ACLs: per-node grants for principals, evaluated fail-closed.
 *
 * A grant sits on one node and carries a right set plus an `inherited` flag. Access is decided by
 * walking from the target node up to the root: a grant on the node itself always applies; a grant on an
 * ancestor applies only when `inherited` is set (a directory ACL that propagates to children). Unknown
 * node or no matching grant DENIES — nothing is visible unless a grant put it in reach.
 *
 * Grants are additive per `(node, principal)`: granting more rights unions them. `inherited` follows
 * the same additive discipline — an EXPLICIT flag wins, but a grant that says nothing about
 * inheritance leaves the existing flag alone. Silently defaulting it to `false` on merge meant an
 * unrelated later grant (a runtime scope sync topping up one right, say) revoked an operator's
 * inherited grant across the whole subtree — a privilege change nobody asked for and nothing recorded.
 * Revoke subtracts named rights (or all), removing the entry when empty. This is pure over a
 * {@link MemoryScopeTree}; it owns no persistence.
 */

import { fail } from "./errors.js";
import type { MemoryScopeTree } from "./scope-tree.js";
import { MEMORY_RIGHTS, type MemoryAccessDecision, type MemoryGrant, type MemoryRight } from "./types.js";

/** Caller input to {@link MemoryAcl.grant}. */
export interface MemoryGrantInput {
  /** Path of the scope node the grant sits on, such as `org:acme/team:search`. */
  readonly node: string;
  /** The principal receiving the rights. Must be non-blank. */
  readonly principalId: string;
  /**
   * Rights to grant: any of `read`, `write`, `consolidate` and `delete`. At least one is required; they are
   * added to any rights the principal already holds on the node.
   */
  readonly rights: readonly MemoryRight[];
  /**
   * Whether the grant also applies to every node below this one. When omitted, an existing grant keeps its
   * setting, and a new grant does not propagate.
   */
  readonly inherited?: boolean;
  /** Who issued the grant, recorded on it. */
  readonly grantedBy: string;
  /** When the grant was issued, as an ISO-8601 timestamp, recorded on it. */
  readonly grantedAt: string;
}

/** The pure access-control layer over a scope tree. */
export interface MemoryAcl {
  /**
   * Add/merge a grant for one principal on one node. Rights union; an EXPLICIT `inherited` wins and
   * an omitted one preserves whatever the existing grant carried (a merge never silently narrows).
   */
  grant(input: MemoryGrantInput): MemoryGrant;
  /** Remove named rights (or all rights) for a principal on a node. Idempotent. */
  revoke(node: string, principalId: string, rights?: readonly MemoryRight[]): void;
  /** Grants stored directly on a node. */
  directGrants(node: string): readonly MemoryGrant[];
  /** Every grant, in no particular order. */
  listGrants(): readonly MemoryGrant[];
  /** Decide whether `principalId` may exercise `right` at `node`; fail-closed. */
  evaluate(tree: MemoryScopeTree, principalId: string, node: string, right: MemoryRight): MemoryAccessDecision;
}

/**
 * Creates an empty in-memory grant registry that merges rights and evaluates direct or inherited ancestor grants.
 * Unknown nodes and rights without a matching grant are denied.
 */
export function createMemoryAcl(): MemoryAcl {
  return new MemoryAclImpl();
}

class MemoryAclImpl implements MemoryAcl {
  /** node path -> principal id -> grant. */
  private readonly byNode = new Map<string, Map<string, MemoryGrant>>();

  grant(input: MemoryGrantInput): MemoryGrant {
    const principalId = input.principalId?.trim() ?? "";
    const node = input.node?.trim() ?? "";
    if (principalId.length === 0) {
      fail("MMS_INVALID_PRINCIPAL", "Grant requires a principalId.", { node });
    }
    const rights = normalizeRights(input.rights);
    if (rights.length === 0) {
      fail("MMS_INVALID_GRANT", "Grant requires at least one right.", { node, principalId });
    }
    const principals = this.byNode.get(node) ?? new Map<string, MemoryGrant>();
    const existing = principals.get(principalId);
    const merged = existing ? normalizeRights([...existing.rights, ...rights]) : rights;
    const grant: MemoryGrant = {
      node,
      principalId,
      rights: merged,
      // Explicit wins; omitted keeps what the prior grant held (see the module header on merges).
      inherited: ownField(input, "inherited") ?? existing?.inherited ?? false, // an inherited `inherited` never widens a grant
      grantedBy: input.grantedBy,
      grantedAt: input.grantedAt
    };
    principals.set(principalId, grant);
    this.byNode.set(node, principals);
    return grant;
  }

  revoke(node: string, principalId: string, rights?: readonly MemoryRight[]): void {
    const principals = this.byNode.get(node);
    const existing = principals?.get(principalId);
    if (principals === undefined || existing === undefined) {
      return;
    }
    if (rights === undefined || rights.length === 0) {
      principals.delete(principalId);
    } else {
      const remaining = existing.rights.filter((right) => !rights.includes(right));
      if (remaining.length === 0) {
        principals.delete(principalId);
      } else {
        principals.set(principalId, { ...existing, rights: remaining });
      }
    }
    if (principals.size === 0) {
      this.byNode.delete(node);
    }
  }

  directGrants(node: string): readonly MemoryGrant[] {
    return Array.from(this.byNode.get(node)?.values() ?? []);
  }

  listGrants(): readonly MemoryGrant[] {
    const grants: MemoryGrant[] = [];
    for (const principals of this.byNode.values()) {
      grants.push(...principals.values());
    }
    return grants;
  }

  evaluate(tree: MemoryScopeTree, principalId: string, node: string, right: MemoryRight): MemoryAccessDecision {
    const target = tree.getNode(node);
    if (target === undefined) {
      return { allowed: false, principalId, node, right, reason: `unknown node: ${node}` };
    }
    const direct = this.byNode.get(target.path)?.get(principalId);
    if (direct !== undefined && direct.rights.includes(right)) {
      return { allowed: true, principalId, node: target.path, right, reason: "granted on node", grantedVia: target.path };
    }
    for (const ancestor of tree.ancestors(target.path)) {
      const grant = this.byNode.get(ancestor.path)?.get(principalId);
      if (grant !== undefined && grant.inherited && grant.rights.includes(right)) {
        return {
          allowed: true,
          principalId,
          node: target.path,
          right,
          reason: `inherited from ${ancestor.path}`,
          grantedVia: ancestor.path
        };
      }
    }
    return { allowed: false, principalId, node: target.path, right, reason: `no ${right} grant for ${principalId}` };
  }
}

function normalizeRights(rights: readonly MemoryRight[]): readonly MemoryRight[] {
  const seen = new Set<MemoryRight>();
  for (const right of rights ?? []) {
    if (MEMORY_RIGHTS.includes(right)) {
      seen.add(right);
    }
  }
  // Deterministic canonical order.
  return MEMORY_RIGHTS.filter((right) => seen.has(right));
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
