/**
 * Server-Aggregated 3-Zoom Hyperscale Projection Engine (`SwarmProjectionEngine`).
 *
 * Guarantees O(visible) query latency and bounded wire payloads even on 1,000,000-node
 * swarms, shared identically across TUI (`/swarm`), Console UI, and MCP `swarm_tree`.
 *   - Zoom 0: 1-line global Command Ribbon (O(1)).
 *   - Zoom 1: Lazy-expanded rolled-up Org Tree page (O(limit)).
 *   - Zoom 2: Scoped Squad `#seq` Board + worker drill-in (O(messages + leases)).
 */

import type { FractalSwarmEngine } from "./fractal-engine.js";
import { ownField } from "./internal/own.js";
import {
  OMEGA_SWARM_PROTOCOL,
  type FractalNodeRecord,
  type SwarmNodeState,
  type Zoom0CommandBar,
  type Zoom1TreeNodeSummary,
  type Zoom1TreePage,
  type Zoom2SquadBoard,
} from "./types.js";

/** Query parameters for Zoom 1 lazy tree projection. */
export interface Zoom1QueryOptions {
  readonly parentId?: string | undefined;
  readonly cursor?: number | undefined;
  readonly limit?: number | undefined;
  readonly stateFilter?: SwarmNodeState | undefined;
}

/** Query parameters for Zoom 2 scoped squad board projection. */
export interface Zoom2QueryOptions {
  readonly scopeNodeId: string;
  readonly since?: number | undefined;
  readonly limit?: number | undefined;
}

function toNodeSummary(record: FractalNodeRecord, childCount: number): Zoom1TreeNodeSummary {
  return {
    nodeId: record.id,
    parentId: record.parentId,
    depth: record.depth,
    kind: record.kind,
    role: record.role,
    label: record.label,
    state: record.state,
    modelTier: record.modelTier,
    childCount,
    digest: record.digest,
    ...(record.computeProvider !== undefined ? { computeProvider: record.computeProvider } : {}),
    ...(record.computeNodeId !== undefined ? { computeNodeId: record.computeNodeId } : {}),
    rollup: { ...record.rollup },
  };
}

/** O(visible) 3-zoom projection engine backed by `FractalSwarmEngine`. */
export class SwarmProjectionEngine {
  private readonly engine: FractalSwarmEngine;

  constructor(engine: FractalSwarmEngine) {
    this.engine = engine;
  }

  /** Zoom 0: 1-line hyperscale command ribbon computed in O(1) time. */
  projectZoom0(swarmId: string): Zoom0CommandBar {
    const swarm = this.engine.getSwarm(swarmId);
    if (swarm === undefined) {
      throw new Error(`Swarm ${swarmId} not found`);
    }
    const { totalNodes, rootState, maxDepth, rollup } = this.engine.getRootRollup(swarmId);
    const computeMix = this.engine.getComputeMix(swarmId);

    const activeNodes = rollup.activeDescendants + (rootState === "running" ? 1 : 0);
    const waitingNodes = rollup.waitingDescendants + (rootState === "waiting" ? 1 : 0);
    const hibernatedNodes = rollup.hibernatedDescendants + (rootState === "hibernated" ? 1 : 0);
    const completedNodes = rollup.completedDescendants + (rootState === "completed" ? 1 : 0);
    const failedNodes = rollup.failedDescendants + (rootState === "failed" ? 1 : 0);

    const budgetSummary =
      this.engine.budget.getAccount(swarm.rootNodeId) !== undefined
        ? this.engine.budget.getTreeSummary(swarm.rootNodeId)
        : undefined;

    const totalProofs = rollup.verifiedProofs + rollup.failedProofs;
    const proofPassRate =
      totalProofs > 0 ? Number((rollup.verifiedProofs / totalProofs).toFixed(4)) : 1;

    return {
      protocol: OMEGA_SWARM_PROTOCOL,
      zoom: 0,
      swarmId: swarm.id,
      label: swarm.label,
      state: swarm.state,
      totalNodes,
      activeNodes,
      waitingNodes,
      hibernatedNodes,
      completedNodes,
      failedNodes,
      maxDepth,
      computeMix,
      budgetAllocatedMicroUsd: (budgetSummary?.totalAllocatedMicroUsd ?? 0n).toString(),
      budgetSpentMicroUsd: (budgetSummary?.totalSpentMicroUsd ?? 0n).toString(),
      budgetReservedMicroUsd: (budgetSummary?.totalReservedMicroUsd ?? 0n).toString(),
      proofPassRate,
      verifiedProofs: rollup.verifiedProofs,
      failedProofs: rollup.failedProofs,
      generatedAtMs: Date.now(),
    };
  }

  /** Zoom 1: Lazy-expanded rolled-up Org Tree page bounded by `limit`. */
  projectZoom1(swarmId: string, options?: Zoom1QueryOptions): Zoom1TreePage {
    const swarm = this.engine.getSwarm(swarmId);
    if (swarm === undefined) {
      throw new Error(`Swarm ${swarmId} not found`);
    }
    const parentId = ownField(options, "parentId") ?? swarm.rootNodeId;
    const page = this.engine.listChildrenPage(swarmId, parentId, {
      ...(ownField(options, "cursor") !== undefined ? { cursor: ownField(options, "cursor") } : {}),
      ...(ownField(options, "limit") !== undefined ? { limit: ownField(options, "limit") } : {}),
      ...(ownField(options, "stateFilter") !== undefined
        ? { stateFilter: ownField(options, "stateFilter") }
        : {}),
    });

    const items: Zoom1TreeNodeSummary[] = page.nodes.map((node) => {
      const childPage = this.engine.listChildrenPage(swarmId, node.id, { limit: 1 });
      return toNodeSummary(node, childPage.totalChildren);
    });

    return {
      protocol: OMEGA_SWARM_PROTOCOL,
      zoom: 1,
      swarmId,
      parentId,
      totalChildren: page.totalChildren,
      items,
      nextCursor: page.nextCursor,
      summary: this.projectZoom0(swarmId),
    };
  }

  /** Zoom 2: Scoped Squad `#seq` Board + worker drill-in (leases, proofs, budget). */
  projectZoom2(swarmId: string, options: Zoom2QueryOptions): Zoom2SquadBoard {
    const scopeNode = this.engine.getNode(swarmId, options.scopeNodeId, false);
    if (scopeNode === undefined) {
      throw new Error(`Scope node ${options.scopeNodeId} not found in swarm ${swarmId}`);
    }
    const childMeta = this.engine.listChildrenPage(swarmId, options.scopeNodeId, { limit: 1 });
    const messages = this.engine.board.read(swarmId, options.scopeNodeId, {
      ...(ownField(options, "since") !== undefined ? { since: ownField(options, "since") } : {}),
      limit: ownField(options, "limit") ?? 50,
    });
    const latestSeq = this.engine.board.latestSeq(swarmId, options.scopeNodeId);
    const activeLeases = this.engine.leases.listActive(swarmId);
    const recentProofs = this.engine.verifier.listProofs(swarmId, 20);
    const budgetAcct = this.engine.budget.getAccount(options.scopeNodeId);

    return {
      protocol: OMEGA_SWARM_PROTOCOL,
      zoom: 2,
      swarmId,
      scopeNodeId: options.scopeNodeId,
      scopeNode: toNodeSummary(scopeNode, childMeta.totalChildren),
      messages,
      latestSeq,
      activeLeases,
      recentProofs,
      ...(budgetAcct !== undefined
        ? {
            budget: {
              allocatedMicroUsd: budgetAcct.allocatedMicroUsd.toString(),
              spentMicroUsd: budgetAcct.spentMicroUsd.toString(),
              reservedMicroUsd: budgetAcct.reservedMicroUsd.toString(),
              availableMicroUsd: budgetAcct.availableMicroUsd.toString(),
            },
          }
        : {}),
    };
  }
}
