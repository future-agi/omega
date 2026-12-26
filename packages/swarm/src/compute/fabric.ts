/**
 * Universal Run-Anywhere Compute Mesh (`ComputeFabric`).
 *
 * Schedules swarm nodes across heterogeneous execution targets — local worktrees,
 * Apple Silicon / ARM64 / x86_64 user machines, shared host pools, gVisor containers,
 * E2B, Daytona, Modal, Kubernetes, and bridged `@omega/core` SandboxProviders —
 * using Kubernetes-style placement affinity and high-density bin-packing.
 */

import { randomUUID } from "node:crypto";
import { ownField } from "../internal/own.js";
import type {
  ComputeArch,
  ComputeAssignment,
  ComputeExecRequest,
  ComputeExecResult,
  ComputeNodeDescriptor,
  ComputeOs,
  ComputeProvider,
  ComputeProviderKind,
  ComputeSharingMode,
  ComputeWorktreeMode,
  PlacementAffinity,
} from "../types.js";

/** Input to register a compute node in `ComputeFabric`. */
export interface RegisterComputeNodeInput {
  readonly nodeId?: string | undefined;
  readonly label: string;
  readonly provider: ComputeProviderKind;
  readonly arch: ComputeArch;
  readonly os: ComputeOs;
  readonly sharing: ComputeSharingMode;
  readonly maxSlots: number;
  readonly cpuCores: number;
  readonly memoryMb: number;
  readonly hasGpu?: boolean | undefined;
  readonly endpointUrl?: string | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

/** Fleet-wide capacity, health, and bin-packing telemetry. */
export interface ComputeFleetSummary {
  readonly totalNodes: number;
  readonly healthyNodes: number;
  readonly totalSlots: number;
  readonly usedSlots: number;
  readonly sharedHostSlots: number;
  readonly sharedHostUsedSlots: number;
  readonly packingEfficiency: number;
  readonly byProvider: Readonly<Record<string, number>>;
  readonly byArch: Readonly<Record<string, number>>;
  readonly bySharing: Readonly<Record<string, number>>;
}

interface MutableComputeNode {
  readonly nodeId: string;
  readonly label: string;
  readonly provider: ComputeProviderKind;
  readonly arch: ComputeArch;
  readonly os: ComputeOs;
  readonly sharing: ComputeSharingMode;
  readonly maxSlots: number;
  usedSlots: number;
  readonly cpuCores: number;
  readonly memoryMb: number;
  readonly hasGpu: boolean;
  readonly endpointUrl?: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  healthy: boolean;
  lastHeartbeatMs: number;
}

/** Universal compute scheduler and provider registry. */
export class ComputeFabric {
  private readonly providers = new Map<ComputeProviderKind, ComputeProvider>();
  private readonly nodes = new Map<string, MutableComputeNode>();
  private readonly assignments = new Map<string, ComputeAssignment>();
  private readonly assignmentBySwarmNode = new Map<string, string>();
  private readonly staleThresholdMs: number;

  constructor(staleThresholdMs = 60_000) {
    this.staleThresholdMs = staleThresholdMs;
  }

  /** Register a `ComputeProvider` implementation for a provider kind. */
  registerProvider(provider: ComputeProvider): void {
    this.providers.set(provider.kind, provider);
  }

  /** Retrieve a registered provider by kind. */
  getProvider(kind: ComputeProviderKind): ComputeProvider | undefined {
    return this.providers.get(kind);
  }

  /** Register or refresh a compute host/pool node. */
  registerNode(input: RegisterComputeNodeInput): ComputeNodeDescriptor {
    const nodeId = ownField(input, "nodeId") ?? `cnode_${randomUUID()}`;
    const existing = this.nodes.get(nodeId);
    const endpointUrl = ownField(input, "endpointUrl");
    const labels = ownField(input, "labels") ?? {};
    const node: MutableComputeNode = {
      nodeId,
      label: input.label,
      provider: input.provider,
      arch: input.arch,
      os: input.os,
      sharing: input.sharing,
      maxSlots: Math.max(1, input.maxSlots),
      usedSlots: existing?.usedSlots ?? 0,
      cpuCores: Math.max(1, input.cpuCores),
      memoryMb: Math.max(128, input.memoryMb),
      hasGpu: ownField(input, "hasGpu") === true,
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      labels: { ...labels },
      healthy: true,
      lastHeartbeatMs: Date.now(),
    };
    this.nodes.set(nodeId, node);
    return this.toDescriptor(node);
  }

  /** Record a liveness heartbeat for a compute node. */
  heartbeat(nodeId: string, nowMs = Date.now()): ComputeNodeDescriptor | undefined {
    const node = this.nodes.get(nodeId);
    if (node === undefined) return undefined;
    node.healthy = true;
    node.lastHeartbeatMs = nowMs;
    return this.toDescriptor(node);
  }

  /** Mark nodes whose heartbeats exceeded `staleThresholdMs` unhealthy. */
  sweepUnhealthy(nowMs = Date.now()): number {
    let marked = 0;
    for (const node of this.nodes.values()) {
      if (node.healthy && nowMs - node.lastHeartbeatMs > this.staleThresholdMs) {
        node.healthy = false;
        marked += 1;
      }
    }
    return marked;
  }

  /** Remove a compute node from scheduling. */
  unregisterNode(nodeId: string): boolean {
    return this.nodes.delete(nodeId);
  }

  /** List all registered compute nodes. */
  listNodes(): readonly ComputeNodeDescriptor[] {
    return [...this.nodes.values()]
      .map((n) => this.toDescriptor(n))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }

  /**
   * Select the best compute node matching Kubernetes-style placement affinity.
   * Prefers matching `preferredProviders`, co-location with `parentComputeNodeId` when
   * `sharing === "shared-with-parent"`, and best-fit bin-packing on shared hosts.
   */
  selectNode(
    affinity: PlacementAffinity = {},
    parentComputeNodeId?: string,
  ): ComputeNodeDescriptor | null {
    const reqArch = ownField(affinity, "arch");
    const reqOs = ownField(affinity, "os");
    const reqSharing = ownField(affinity, "sharing");
    const reqProviders = ownField(affinity, "preferredProviders");
    const minCpu = ownField(affinity, "minCpuCores") ?? 0;
    const minMem = ownField(affinity, "minMemoryMb") ?? 0;
    const reqGpu = ownField(affinity, "requireGpu") === true;
    const reqLabels = ownField(affinity, "labels");

    let bestNode: MutableComputeNode | null = null;
    let bestScore = -Infinity;

    for (const node of this.nodes.values()) {
      if (!node.healthy) continue;
      if (node.usedSlots >= node.maxSlots) continue;
      if (reqArch !== undefined && node.arch !== reqArch) continue;
      if (reqOs !== undefined && node.os !== reqOs) continue;
      if (reqSharing !== undefined && node.sharing !== reqSharing) {
        if (!(reqSharing === "shared-with-parent" && node.sharing === "shared-pool")) {
          continue;
        }
      }
      if (node.cpuCores < minCpu) continue;
      if (node.memoryMb < minMem) continue;
      if (reqGpu && !node.hasGpu) continue;
      if (reqLabels !== undefined) {
        let labelsMatch = true;
        for (const [k, v] of Object.entries(reqLabels)) {
          if (ownField(node.labels, k) !== v) {
            labelsMatch = false;
            break;
          }
        }
        if (!labelsMatch) continue;
      }

      let score = 0;
      if (reqProviders !== undefined && reqProviders.length > 0) {
        const idx = reqProviders.indexOf(node.provider);
        score += idx >= 0 ? 1_000 - idx * 100 : -200;
      }
      if (
        reqSharing === "shared-with-parent" &&
        parentComputeNodeId !== undefined &&
        node.nodeId === parentComputeNodeId
      ) {
        score += 500;
      }
      // Best-fit bin packing: prefer fuller shared hosts to keep utilization >93% and avoid fragmentation.
      if (node.sharing !== "dedicated") {
        const utilization = node.usedSlots / node.maxSlots;
        score += utilization * 300;
      } else {
        score += (node.maxSlots - node.usedSlots) * 10;
      }

      if (score > bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }

    return bestNode !== null ? this.toDescriptor(bestNode) : null;
  }

  /** Schedule and provision a swarm node onto a matching compute target. */
  async schedule(
    swarmNodeId: string,
    affinity: PlacementAffinity = {},
    parentComputeNodeId?: string,
  ): Promise<ComputeAssignment> {
    const selected = this.selectNode(affinity, parentComputeNodeId);
    if (selected === null) {
      throw new Error(
        `No healthy compute node with capacity matches placement affinity for ${swarmNodeId}`,
      );
    }
    const mutable = this.nodes.get(selected.nodeId);
    if (mutable === undefined) {
      throw new Error(`Selected compute node disappeared: ${selected.nodeId}`);
    }
    mutable.usedSlots += 1;

    const provider = this.providers.get(selected.provider);
    const worktree: ComputeWorktreeMode = ownField(affinity, "worktree") ?? "isolated-branch";
    let assignment: ComputeAssignment;
    if (provider !== undefined) {
      assignment = await provider.provision(swarmNodeId, this.toDescriptor(mutable), affinity);
    } else {
      assignment = {
        assignmentId: `assign_${randomUUID()}`,
        swarmNodeId,
        computeNodeId: selected.nodeId,
        provider: selected.provider,
        arch: selected.arch,
        os: selected.os,
        sharing: selected.sharing,
        worktree,
        assignedAtMs: Date.now(),
      };
    }

    this.assignments.set(assignment.assignmentId, assignment);
    this.assignmentBySwarmNode.set(swarmNodeId, assignment.assignmentId);
    return assignment;
  }

  /** Execute a command through the provider owning `assignmentId`. */
  async execute(assignmentId: string, request: Omit<ComputeExecRequest, "assignmentId">): Promise<ComputeExecResult> {
    const assignment = this.assignments.get(assignmentId);
    if (assignment === undefined) {
      throw new Error(`Unknown compute assignment: ${assignmentId}`);
    }
    const provider = this.providers.get(assignment.provider);
    if (provider === undefined) {
      throw new Error(`No registered ComputeProvider for ${assignment.provider}`);
    }
    return provider.execute(assignment, { ...request, assignmentId });
  }

  /** Release a compute assignment and reclaim its host slot. */
  async release(assignmentId: string): Promise<boolean> {
    const assignment = this.assignments.get(assignmentId);
    if (assignment === undefined) return false;
    const provider = this.providers.get(assignment.provider);
    if (provider !== undefined) {
      await provider.release(assignment);
    }
    const node = this.nodes.get(assignment.computeNodeId);
    if (node !== undefined && node.usedSlots > 0) {
      node.usedSlots -= 1;
    }
    this.assignments.delete(assignmentId);
    this.assignmentBySwarmNode.delete(assignment.swarmNodeId);
    return true;
  }

  /** Get active compute assignment for a swarm node. */
  getAssignmentForSwarmNode(swarmNodeId: string): ComputeAssignment | undefined {
    const id = this.assignmentBySwarmNode.get(swarmNodeId);
    return id !== undefined ? this.assignments.get(id) : undefined;
  }

  /** Compute live fleet packing efficiency and distribution by provider, arch, and sharing mode. */
  getFleetSummary(): ComputeFleetSummary {
    let healthyNodes = 0;
    let totalSlots = 0;
    let usedSlots = 0;
    let sharedHostSlots = 0;
    let sharedHostUsedSlots = 0;
    const byProvider = new Map<string, number>();
    const byArch = new Map<string, number>();
    const bySharing = new Map<string, number>();

    for (const node of this.nodes.values()) {
      if (node.healthy) healthyNodes += 1;
      totalSlots += node.maxSlots;
      usedSlots += node.usedSlots;
      if (node.sharing !== "dedicated") {
        sharedHostSlots += node.maxSlots;
        sharedHostUsedSlots += node.usedSlots;
      }
      byProvider.set(node.provider, (byProvider.get(node.provider) ?? 0) + node.usedSlots);
      byArch.set(node.arch, (byArch.get(node.arch) ?? 0) + node.usedSlots);
      bySharing.set(node.sharing, (bySharing.get(node.sharing) ?? 0) + node.usedSlots);
    }

    // Packing efficiency measures utilization across active (non-empty) shared hosts.
    let activeSharedCapacity = 0;
    let activeSharedUsed = 0;
    for (const node of this.nodes.values()) {
      if (node.sharing !== "dedicated" && node.usedSlots > 0) {
        activeSharedCapacity += node.maxSlots;
        activeSharedUsed += node.usedSlots;
      }
    }
    const packingEfficiency =
      activeSharedCapacity > 0
        ? Number((activeSharedUsed / activeSharedCapacity).toFixed(4))
        : 0;

    return {
      totalNodes: this.nodes.size,
      healthyNodes,
      totalSlots,
      usedSlots,
      sharedHostSlots,
      sharedHostUsedSlots,
      packingEfficiency,
      byProvider: Object.fromEntries(byProvider),
      byArch: Object.fromEntries(byArch),
      bySharing: Object.fromEntries(bySharing),
    };
  }

  private toDescriptor(node: MutableComputeNode): ComputeNodeDescriptor {
    return {
      nodeId: node.nodeId,
      label: node.label,
      provider: node.provider,
      arch: node.arch,
      os: node.os,
      sharing: node.sharing,
      maxSlots: node.maxSlots,
      usedSlots: node.usedSlots,
      cpuCores: node.cpuCores,
      memoryMb: node.memoryMb,
      hasGpu: node.hasGpu,
      ...(node.endpointUrl !== undefined ? { endpointUrl: node.endpointUrl } : {}),
      labels: node.labels,
      healthy: node.healthy,
      lastHeartbeatMs: node.lastHeartbeatMs,
    };
  }
}
