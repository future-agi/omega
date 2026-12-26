/**
 * Hierarchical Atomic BigInt Micro-USD Budget Sub-Lease Ledger.
 *
 * Guarantees `$0.000000` overshoot across arbitrary tree depth and concurrent
 * reservations:
 *   - Every node's `spentMicroUsd + reservedMicroUsd + subLeasedMicroUsd <= allocatedMicroUsd`.
 *   - Every child sub-lease deducts from the parent's free headroom atomically.
 *   - Unused sub-lease funds return automatically to the parent on `releaseUnused`.
 */

import { randomUUID } from "node:crypto";
import type { BudgetAccountSnapshot, BudgetReservation } from "./types.js";

interface MutableBudgetAccount {
  readonly nodeId: string;
  readonly parentId: string | null;
  allocatedMicroUsd: bigint;
  subLeasedMicroUsd: bigint;
  reservedMicroUsd: bigint;
  spentMicroUsd: bigint;
  readonly children: Set<string>;
}

interface MutableReservation {
  readonly reservationId: string;
  readonly nodeId: string;
  readonly amountMicroUsd: bigint;
  readonly createdAtMs: number;
  settled: boolean;
}

/** Aggregate invariant report for a budget tree. */
export interface BudgetTreeSummary {
  readonly rootNodeId: string;
  readonly totalAllocatedMicroUsd: bigint;
  readonly totalSpentMicroUsd: bigint;
  readonly totalReservedMicroUsd: bigint;
  readonly totalAvailableMicroUsd: bigint;
  readonly overshootMicroUsd: bigint;
  readonly accountCount: number;
}

/** Hierarchical atomic micro-USD budget ledger using exact `bigint` arithmetic. */
export class HierarchicalBudgetLedger {
  private readonly accounts = new Map<string, MutableBudgetAccount>();
  private readonly reservations = new Map<string, MutableReservation>();

  /** Create a root budget account for a swarm root node. */
  createRoot(rootNodeId: string, capMicroUsd: bigint): BudgetAccountSnapshot {
    if (capMicroUsd < 0n) {
      throw new RangeError("capMicroUsd must be non-negative");
    }
    if (this.accounts.has(rootNodeId)) {
      throw new Error(`Budget root already exists for node ${rootNodeId}`);
    }
    const account: MutableBudgetAccount = {
      nodeId: rootNodeId,
      parentId: null,
      allocatedMicroUsd: capMicroUsd,
      subLeasedMicroUsd: 0n,
      reservedMicroUsd: 0n,
      spentMicroUsd: 0n,
      children: new Set<string>(),
    };
    this.accounts.set(rootNodeId, account);
    return this.snapshot(account);
  }

  /** Carve a sub-lease from `parentNodeId`'s available headroom into `childNodeId`. */
  allocateSubLease(
    parentNodeId: string,
    childNodeId: string,
    amountMicroUsd: bigint,
  ): BudgetAccountSnapshot {
    if (amountMicroUsd < 0n) {
      throw new RangeError("amountMicroUsd must be non-negative");
    }
    const parent = this.requireAccount(parentNodeId);
    const parentAvailable = this.available(parent);
    if (amountMicroUsd > parentAvailable) {
      throw new Error(
        `Insufficient budget headroom on ${parentNodeId}: requested ${amountMicroUsd.toString()} micro-USD, available ${parentAvailable.toString()} micro-USD`,
      );
    }

    const existing = this.accounts.get(childNodeId);
    if (existing !== undefined) {
      if (existing.parentId !== parentNodeId) {
        throw new Error(
          `Node ${childNodeId} already belongs to parent ${existing.parentId ?? "root"}, cannot sub-lease from ${parentNodeId}`,
        );
      }
      parent.subLeasedMicroUsd += amountMicroUsd;
      existing.allocatedMicroUsd += amountMicroUsd;
      return this.snapshot(existing);
    }

    parent.subLeasedMicroUsd += amountMicroUsd;
    parent.children.add(childNodeId);
    const child: MutableBudgetAccount = {
      nodeId: childNodeId,
      parentId: parentNodeId,
      allocatedMicroUsd: amountMicroUsd,
      subLeasedMicroUsd: 0n,
      reservedMicroUsd: 0n,
      spentMicroUsd: 0n,
      children: new Set<string>(),
    };
    this.accounts.set(childNodeId, child);
    return this.snapshot(child);
  }

  /** Atomically reserve `amountMicroUsd` from `nodeId`, returning `null` if over budget. */
  tryReserve(nodeId: string, amountMicroUsd: bigint): BudgetReservation | null {
    if (amountMicroUsd < 0n) {
      throw new RangeError("amountMicroUsd must be non-negative");
    }
    const account = this.accounts.get(nodeId);
    if (account === undefined) {
      return null;
    }
    if (amountMicroUsd > this.available(account)) {
      return null;
    }
    account.reservedMicroUsd += amountMicroUsd;
    const ticket: MutableReservation = {
      reservationId: `res_${randomUUID()}`,
      nodeId,
      amountMicroUsd,
      createdAtMs: Date.now(),
      settled: false,
    };
    this.reservations.set(ticket.reservationId, ticket);
    return { ...ticket };
  }

  /** Atomically reserve `amountMicroUsd`, throwing when headroom is exhausted. */
  reserve(nodeId: string, amountMicroUsd: bigint): BudgetReservation {
    const ticket = this.tryReserve(nodeId, amountMicroUsd);
    if (ticket === null) {
      const account = this.accounts.get(nodeId);
      const avail = account !== undefined ? this.available(account) : 0n;
      throw new Error(
        `Budget reservation denied for ${nodeId}: requested ${amountMicroUsd.toString()} micro-USD, available ${avail.toString()} micro-USD`,
      );
    }
    return ticket;
  }

  /**
   * Settle an active reservation with the actual spent micro-USD.
   * Any unused portion of the reservation returns immediately to the node's available headroom.
   * Rejects settlement above the reserved ceiling (zero overshoot guarantee).
   */
  settle(reservationId: string, actualSpentMicroUsd: bigint): BudgetAccountSnapshot {
    if (actualSpentMicroUsd < 0n) {
      throw new RangeError("actualSpentMicroUsd must be non-negative");
    }
    const ticket = this.reservations.get(reservationId);
    if (ticket === undefined) {
      throw new Error(`Unknown budget reservation ${reservationId}`);
    }
    if (ticket.settled) {
      throw new Error(`Budget reservation ${reservationId} already settled`);
    }
    if (actualSpentMicroUsd > ticket.amountMicroUsd) {
      throw new Error(
        `Actual spend ${actualSpentMicroUsd.toString()} exceeds reserved ceiling ${ticket.amountMicroUsd.toString()}`,
      );
    }
    const account = this.requireAccount(ticket.nodeId);
    account.reservedMicroUsd -= ticket.amountMicroUsd;
    account.spentMicroUsd += actualSpentMicroUsd;
    ticket.settled = true;
    return this.snapshot(account);
  }

  /** Cancel an unused reservation and return 100% of its funds to available headroom. */
  cancelReservation(reservationId: string): BudgetAccountSnapshot {
    return this.settle(reservationId, 0n);
  }

  /**
   * Automatically return all unused headroom from `nodeId` (and recursively its children)
   * back up to its parent account. Returns the total micro-USD returned to the parent.
   */
  releaseUnused(nodeId: string): bigint {
    const account = this.requireAccount(nodeId);
    for (const childId of account.children) {
      this.releaseUnused(childId);
    }
    if (account.parentId === null) {
      return 0n;
    }
    const free = this.available(account);
    if (free <= 0n) {
      return 0n;
    }
    const parent = this.requireAccount(account.parentId);
    account.allocatedMicroUsd -= free;
    parent.subLeasedMicroUsd -= free;
    return free;
  }

  /** Read a single node's budget snapshot. */
  getAccount(nodeId: string): BudgetAccountSnapshot | undefined {
    const account = this.accounts.get(nodeId);
    return account !== undefined ? this.snapshot(account) : undefined;
  }

  /** Compute exact tree-wide totals and overshoot check rooted at `rootNodeId`. */
  getTreeSummary(rootNodeId: string): BudgetTreeSummary {
    const root = this.requireAccount(rootNodeId);
    let totalSpent = 0n;
    let totalReserved = 0n;
    let totalAvailable = 0n;
    let count = 0;

    const stack: MutableBudgetAccount[] = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) continue;
      count += 1;
      totalSpent += current.spentMicroUsd;
      totalReserved += current.reservedMicroUsd;
      totalAvailable += this.available(current);
      for (const childId of current.children) {
        const child = this.accounts.get(childId);
        if (child !== undefined) {
          stack.push(child);
        }
      }
    }

    const accounted = totalSpent + totalReserved;
    const overshoot = accounted > root.allocatedMicroUsd ? accounted - root.allocatedMicroUsd : 0n;
    return {
      rootNodeId,
      totalAllocatedMicroUsd: root.allocatedMicroUsd,
      totalSpentMicroUsd: totalSpent,
      totalReservedMicroUsd: totalReserved,
      totalAvailableMicroUsd: totalAvailable,
      overshootMicroUsd: overshoot,
      accountCount: count,
    };
  }

  /** Verify conservation and zero-overshoot invariants across the entire tree. */
  verifyInvariant(rootNodeId: string): boolean {
    const summary = this.getTreeSummary(rootNodeId);
    if (summary.overshootMicroUsd !== 0n) {
      return false;
    }
    return (
      summary.totalSpentMicroUsd +
        summary.totalReservedMicroUsd +
        summary.totalAvailableMicroUsd ===
      summary.totalAllocatedMicroUsd
    );
  }

  private available(account: MutableBudgetAccount): bigint {
    return (
      account.allocatedMicroUsd -
      account.subLeasedMicroUsd -
      account.reservedMicroUsd -
      account.spentMicroUsd
    );
  }

  private requireAccount(nodeId: string): MutableBudgetAccount {
    const account = this.accounts.get(nodeId);
    if (account === undefined) {
      throw new Error(`Budget account not found for node ${nodeId}`);
    }
    return account;
  }

  private snapshot(account: MutableBudgetAccount): BudgetAccountSnapshot {
    return {
      nodeId: account.nodeId,
      parentId: account.parentId,
      allocatedMicroUsd: account.allocatedMicroUsd,
      subLeasedMicroUsd: account.subLeasedMicroUsd,
      reservedMicroUsd: account.reservedMicroUsd,
      spentMicroUsd: account.spentMicroUsd,
      availableMicroUsd: this.available(account),
    };
  }
}
