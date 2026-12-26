import { createHash } from "node:crypto";
import type {
  SocietyBoardMember,
  SocietyBoardStatus,
  SocietyBoardView,
} from "@omega/studio-protocol";
import { ownField } from "../../own-fields.js";
import { pathSegment } from "../../path-segment.js";
import { FrameParser } from "../../runs-stream.js";
import { sameHostFetch } from "../../same-host-fetch.js";
import type { SocietyStatus, SocietyTree, SocietyTreeNode } from "../../society/contract.js";
import type { SocietyLaneTreeSummary } from "../society-lane-tree.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "../terminal-text-sanitizer.js";

/** Wire protocol shared between Console `/workspace/swarms/fabric/*` and the Omega TUI. */
export const SWARM_PROJECTION_PROTOCOL = "omega-swarm-projection/v1" as const;

export const SWARM_FABRIC_BASE_PATH = "/workspace/swarms/fabric" as const;

export type SwarmZoomLevel = 0 | 1 | 2;

export type SwarmNodeState =
  "running" | "idle" | "done" | "failed" | "paused" | "blocked" | "awaiting_approval";

export type SwarmComputeProvider =
  "mac-arm64" | "linux-arm64" | "linux-x64" | "e2b" | "daytona" | "cloud" | "shared";

export interface SwarmComputeMix {
  readonly arm64: number;
  readonly cloud: number;
  readonly e2b: number;
  readonly shared: number;
}

export interface SwarmMerkleProofBadge {
  readonly rootHash: string;
  readonly shortRoot: string;
  readonly leafCount: number;
  readonly verifiedCount: number;
  readonly verified: boolean;
  readonly algorithm: "sha256-merkle-v1";
  readonly lastVerifiedAt?: string;
}

export interface SwarmCommandRibbon {
  readonly swarmId: string;
  readonly title: string;
  readonly state: "running" | "paused" | "completed" | "halted" | "idle";
  readonly totalAgents: number;
  readonly activeAgents: number;
  readonly doneAgents: number;
  readonly failedAgents: number;
  readonly computeMix: SwarmComputeMix;
  /** Exact BigInt integer string in micro-USD (1 USD = 1_000_000 micro-USD). */
  readonly spendMicroUsd: string;
  /** Exact BigInt integer string in micro-USD (0 means uncapped). */
  readonly budgetCapMicroUsd: string;
  /** Percentage of verified outputs (0..100). */
  readonly proofPassPct: number;
  readonly activeLeases: number;
  readonly leaseConflicts: number;
  readonly merkleProof: SwarmMerkleProofBadge;
  readonly updatedAt?: string;
}

export interface SwarmOrgTreeNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly label: string;
  readonly tier: "root" | "department" | "squad" | "role" | "worker";
  readonly depth: number;
  readonly state: SwarmNodeState;
  readonly agentCount: number;
  readonly activeCount: number;
  readonly doneCount: number;
  readonly failedCount: number;
  readonly childCount: number;
  readonly expanded: boolean;
  readonly modelTier?: string;
  readonly computePool?: string;
  readonly arch?: string;
  readonly spendMicroUsd?: string;
  readonly proofPassPct?: number;
}

export type SwarmBoardBadge =
  "done" | "verified_pass" | "hitl" | "blocked" | "handover" | "fork" | "evolve" | "race";

export interface SwarmBoardMessage {
  readonly seq: number;
  readonly author: string;
  readonly squadId: string;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly badges: readonly SwarmBoardBadge[];
  readonly timestamp: string;
  readonly nodeHost?: string;
  readonly arch?: string;
  readonly merkleLeafHash?: string;
}

export interface SwarmWorkerRow {
  readonly id: string;
  readonly label: string;
  readonly squadId: string;
  readonly state: SwarmNodeState;
  readonly modelTier: string;
  readonly computeNode: string;
  readonly arch: string;
  readonly provider: SwarmComputeProvider;
  readonly currentTask?: string;
  readonly lastTool?: string;
  readonly toolCount: number;
  readonly spendMicroUsd?: string;
}

export interface SwarmFileLeaseRow {
  readonly leaseId: string;
  readonly holderId: string;
  readonly pathPattern: string;
  readonly mode: "exclusive" | "shared";
  readonly conflictCount: number;
  readonly expiresAt?: string;
}

export interface SwarmComputeNodeRow {
  readonly nodeId: string;
  readonly label: string;
  readonly arch: string;
  readonly provider: SwarmComputeProvider;
  readonly health: "online" | "draining" | "offline";
  readonly activeAgents: number;
  readonly maxAgents: number;
  readonly ramGb?: number;
  readonly cpuCores?: number;
  readonly zone?: string;
}

export interface SwarmOrgBlueprint {
  readonly blueprintId: string;
  readonly title: string;
  readonly summary: string;
  readonly defaultAgents: number;
  readonly maxAgents: number;
  readonly departments: readonly string[];
  readonly recommendedPool: string;
  readonly verificationMode: "merkle-strict" | "tribunal" | "standard";
}

export interface SwarmScopedBoard {
  readonly squadId: string;
  readonly squadLabel: string;
  readonly messages: readonly SwarmBoardMessage[];
  readonly workers: readonly SwarmWorkerRow[];
  readonly leases: readonly SwarmFileLeaseRow[];
  readonly totalMessages: number;
  readonly lastSeq: number;
}

export interface SwarmOrgTreeSlice {
  readonly nodes: readonly SwarmOrgTreeNode[];
  readonly totalNodeCount: number;
  readonly visibleCap: number;
  readonly truncated: boolean;
  readonly parentId: string | null;
}

export interface SwarmProjectionSnapshot {
  readonly protocol: typeof SWARM_PROJECTION_PROTOCOL;
  readonly zoom: SwarmZoomLevel;
  readonly ribbon: SwarmCommandRibbon;
  readonly tree: SwarmOrgTreeSlice;
  readonly board: SwarmScopedBoard;
  readonly computeNodes: readonly SwarmComputeNodeRow[];
  readonly cursor: number;
}

export interface SwarmRibbonDelta {
  readonly title?: string;
  readonly state?: SwarmCommandRibbon["state"];
  readonly totalAgents?: number;
  readonly activeAgents?: number;
  readonly doneAgents?: number;
  readonly failedAgents?: number;
  readonly computeMix?: SwarmComputeMix;
  readonly spendMicroUsd?: string;
  readonly budgetCapMicroUsd?: string;
  readonly proofPassPct?: number;
  readonly activeLeases?: number;
  readonly leaseConflicts?: number;
  readonly merkleProof?: SwarmMerkleProofBadge;
  readonly updatedAt?: string;
}

export type SwarmProjectionStreamEvent =
  | {
      readonly type: "snapshot";
      readonly cursor: number;
      readonly snapshot: SwarmProjectionSnapshot;
    }
  | {
      readonly type: "ribbon.delta";
      readonly cursor: number;
      readonly ribbon: SwarmRibbonDelta;
    }
  | { readonly type: "tree.upsert"; readonly cursor: number; readonly node: SwarmOrgTreeNode }
  | { readonly type: "board.message"; readonly cursor: number; readonly message: SwarmBoardMessage }
  | { readonly type: "worker.upsert"; readonly cursor: number; readonly worker: SwarmWorkerRow }
  | { readonly type: "lease.upsert"; readonly cursor: number; readonly lease: SwarmFileLeaseRow }
  | {
      readonly type: "merkle.verified";
      readonly cursor: number;
      readonly merkleProof: SwarmMerkleProofBadge;
    };

export interface SwarmScaleResult {
  readonly swarmId: string;
  readonly previousAgents: number;
  readonly targetAgents: number;
  readonly computeMix: SwarmComputeMix;
  readonly estimatedBurnMicroUsdPerMin: string;
  readonly applied: boolean;
  readonly mode: "live" | "plan";
}

export interface SwarmForkResult {
  readonly parentSwarmId: string;
  readonly forkedSwarmId: string;
  readonly fromSeq: number;
  readonly inheritedMessages: number;
  readonly merkleAnchor: string;
  readonly goal: string;
  readonly applied: boolean;
  readonly mode: "live" | "plan";
}

export interface SwarmEvolveResult {
  readonly swarmId: string;
  readonly generation: number;
  readonly goal: string;
  readonly mutations: readonly string[];
  readonly projectedSpeedupPct: number;
  readonly merkleRoot: string;
  readonly applied: boolean;
  readonly mode: "live" | "plan";
}

export interface SwarmRaceCandidate {
  readonly candidateId: string;
  readonly topology: string;
  readonly proofScore: number;
  readonly spendMicroUsd: string;
  readonly merkleShortRoot: string;
  readonly winner: boolean;
}

export interface SwarmRaceResult {
  readonly swarmId: string;
  readonly goal: string;
  readonly candidates: readonly SwarmRaceCandidate[];
  readonly winnerId: string;
  readonly applied: boolean;
  readonly mode: "live" | "plan";
}

export interface SwarmMcpClientConfig {
  readonly client: "claude" | "cursor" | "codex" | "antigravity" | "windsurf";
  readonly displayName: string;
  readonly configPath: string;
  readonly toolCount: number;
  readonly config: {
    readonly mcpServers: {
      readonly "omega-swarm": {
        readonly command: string;
        readonly args: readonly string[];
        readonly env: Readonly<Record<string, string>>;
      };
    };
  };
}

export interface SwarmFabricClient {
  readonly listSwarms: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<readonly SwarmCommandRibbon[]>;
  readonly fetchTree: (
    swarmId: string,
    options?: {
      readonly zoom?: SwarmZoomLevel;
      readonly parentId?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    },
  ) => Promise<SwarmProjectionSnapshot>;
  readonly fetchBoard?: (
    swarmId: string,
    options?: {
      readonly since?: number;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    },
  ) => Promise<readonly SwarmBoardMessage[]>;
  readonly scaleSwarm: (
    swarmId: string,
    targetAgents: number,
    options?: { readonly pool?: string; readonly dryRun?: boolean; readonly signal?: AbortSignal },
  ) => Promise<SwarmScaleResult>;
  readonly listNodes: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<readonly SwarmComputeNodeRow[]>;
  readonly listOrgs: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<readonly SwarmOrgBlueprint[]>;
  readonly launchOrg: (
    blueprintId: string,
    options?: { readonly targetAgents?: number; readonly signal?: AbortSignal },
  ) => Promise<SwarmCommandRibbon>;
  readonly fetchMerkleProof: (
    swarmId: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<SwarmMerkleProofBadge>;
  readonly fetchMcpConfigs: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<readonly SwarmMcpClientConfig[]>;
  readonly forkSwarm: (
    swarmId: string,
    fromSeq: number,
    options?: { readonly goal?: string; readonly signal?: AbortSignal },
  ) => Promise<SwarmForkResult>;
  readonly evolveSwarm: (
    swarmId: string,
    options?: {
      readonly generations?: number;
      readonly goal?: string;
      readonly signal?: AbortSignal;
    },
  ) => Promise<SwarmEvolveResult>;
  readonly raceSwarm: (
    swarmId: string,
    options?: {
      readonly candidates?: number;
      readonly goal?: string;
      readonly signal?: AbortSignal;
    },
  ) => Promise<SwarmRaceResult>;
  readonly subscribeStream: (
    swarmId: string,
    onEvent: (evt: SwarmProjectionStreamEvent) => void,
    options?: {
      readonly signal?: AbortSignal;
      readonly zoom?: SwarmZoomLevel;
      readonly since?: number;
      readonly reconnectDelayMs?: number;
      readonly maxReconnects?: number;
      readonly idleTimeoutMs?: number;
    },
  ) => Promise<void>;
}

export const BUILTIN_SWARM_ORG_BLUEPRINTS: readonly SwarmOrgBlueprint[] = [
  {
    blueprintId: "engineering-org",
    title: "Autonomous Engineering Org",
    summary:
      "Architects, implementers, security auditors, and CI verifiers with strict file leasing.",
    defaultAgents: 24,
    maxAgents: 100_000,
    departments: ["architecture", "implementation", "verification", "release-ops"],
    recommendedPool: "hybrid-arm64-cloud",
    verificationMode: "merkle-strict",
  },
  {
    blueprintId: "research-lab",
    title: "Deep Research & Synthesis Lab",
    summary: "Parallel literature scouts, citation checkers, and tribunal synthesis writers.",
    defaultAgents: 64,
    maxAgents: 250_000,
    departments: ["discovery", "fact-check", "synthesis", "citation-proof"],
    recommendedPool: "cloud-burst",
    verificationMode: "tribunal",
  },
  {
    blueprintId: "security-audit-squad",
    title: "Adversarial Security Audit Squad",
    summary: "Static analyzers, fuzzers, exploit verifiers, and patch reviewers.",
    defaultAgents: 16,
    maxAgents: 10_000,
    departments: ["static-analysis", "sandbox-fuzzing", "patch-verification"],
    recommendedPool: "e2b-isolated",
    verificationMode: "merkle-strict",
  },
  {
    blueprintId: "hyperscale-fleet",
    title: "Hyperscale 1M-Agent Benchmark Fleet",
    summary:
      "Hierarchical 4-tier department/squad/role/worker org with O(visible) rolled-up telemetry.",
    defaultAgents: 1_000_000,
    maxAgents: 1_000_000,
    departments: [
      "platform",
      "data-mesh",
      "runtime",
      "verification",
      "security",
      "docs",
      "infra",
      "evals",
    ],
    recommendedPool: "heterogeneous-mesh",
    verificationMode: "merkle-strict",
  },
];

export const SWARM_MCP_TOOL_COUNT = 35;

/** Format large counts compactly (`1M`, `12.5k`, `500`) without losing readability. */
export function formatCompactCount(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return Number.isInteger(millions)
      ? `${millions}M`
      : `${millions.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (safe >= 1_000) {
    const thousands = Math.floor((safe / 1_000) * 10) / 10;
    return Number.isInteger(thousands)
      ? `${thousands}k`
      : `${thousands.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(safe);
}

/** Parse an integer decimal micro-USD string safely to BigInt (never loses precision to IEEE-754). */
export function parseMicroUsd(value: string | bigint | number): bigint {
  if (typeof value === "bigint") {
    return value < 0n ? 0n : value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return 0n;
    return BigInt(Math.round(value));
  }
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return 0n;
  }
  return BigInt(trimmed);
}

/** Format exact BigInt micro-USD (`1_250_000` -> `$1.25`, `500` -> `$0.0005`). */
export function formatMicroUsd(value: string | bigint | number): string {
  const micro = parseMicroUsd(value);
  const dollars = micro / 1_000_000n;
  const rem = micro % 1_000_000n;
  const dollarStr = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  if (micro > 0n && micro < 100n) {
    const frac6 = rem.toString().padStart(6, "0");
    return `$${dollarStr}.${frac6}`;
  }
  if (micro > 0n && micro < 10_000n) {
    const frac4 = (rem / 100n).toString().padStart(4, "0");
    return `$${dollarStr}.${frac4}`;
  }
  const cents = (rem / 10_000n).toString().padStart(2, "0");
  return `$${dollarStr}.${cents}`;
}

/** Convert USD float from legacy SocietyBoard totals into exact micro-USD string. */
export function usdToMicroUsdString(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "0";
  return BigInt(Math.round(usd * 1_000_000)).toString();
}

/** Compute a deterministic SHA-256 Merkle tree root over ordered string leaves. */
export function computeMerkleRootHex(leaves: readonly string[]): string {
  if (leaves.length === 0) {
    return createHash("sha256").update("omega-swarm-empty-merkle-v1").digest("hex");
  }
  let layer: string[] = leaves.map((leaf) =>
    createHash("sha256").update(`leaf:${leaf}`).digest("hex"),
  );
  while (layer.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i] ?? "";
      const right = layer[i + 1] ?? left;
      next.push(createHash("sha256").update(`node:${left}:${right}`).digest("hex"));
    }
    layer = next;
  }
  return layer[0] ?? createHash("sha256").update("omega-swarm-empty-merkle-v1").digest("hex");
}

export function buildMerkleProofBadge(
  leaves: readonly string[],
  verifiedCount: number,
  lastVerifiedAt?: string,
): SwarmMerkleProofBadge {
  const rootHash = computeMerkleRootHex(leaves);
  const clampedVerified = Math.max(0, Math.min(leaves.length, verifiedCount));
  return {
    rootHash,
    shortRoot: rootHash.slice(0, 12),
    leafCount: leaves.length,
    verifiedCount: clampedVerified,
    verified: leaves.length === 0 || clampedVerified === leaves.length,
    algorithm: "sha256-merkle-v1",
    ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
  };
}

/** Extract unique `@mentions` from a swarm board message. */
export function extractMentions(text: string): readonly string[] {
  const matches = text.match(/@[a-z0-9][a-z0-9._-]*/giu);
  if (matches === null) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const lowered = m.toLowerCase();
    if (!seen.has(lowered)) {
      seen.add(lowered);
      out.push(lowered);
    }
  }
  return out;
}

/** Extract canonical board badges (`[done]`, `[VERIFIED PASS]`, `[HITL]`, `[blocked]`, `[handover]`). */
export function extractBoardBadges(text: string): readonly SwarmBoardBadge[] {
  const badges: SwarmBoardBadge[] = [];
  if (/\[done\]/iu.test(text)) badges.push("done");
  if (/\[verified\s+pass\]/iu.test(text)) badges.push("verified_pass");
  if (/\[hitl\]/iu.test(text)) badges.push("hitl");
  if (/\[blocked\]/iu.test(text)) badges.push("blocked");
  if (/\[handover\]/iu.test(text)) badges.push("handover");
  if (/\[fork\]/iu.test(text)) badges.push("fork");
  if (/\[evolve\]/iu.test(text)) badges.push("evolve");
  if (/\[race\]/iu.test(text)) badges.push("race");
  return badges;
}

/**
 * Pure O(visible) lazy-expansion row projector for Zoom 1 Org Trees.
 * Walks only expanded branches and stops as soon as `maxRows` rows are collected, so 1,000,000-node
 * trees never force Ink to allocate or lay out off-screen rows.
 */
export function buildVisibleOrgRows(
  nodes: readonly SwarmOrgTreeNode[],
  expandedIds: ReadonlySet<string>,
  maxRows: number,
  totalNodeCount?: number,
  rootParentId: string | null = null,
  explicitExpansion = false,
): { readonly rows: readonly SwarmOrgTreeNode[]; readonly hiddenCount: number } {
  const limit = Math.max(1, Math.floor(maxRows));
  const nodeIds = new Set(nodes.map((n) => n.id));
  const childrenByParent = new Map<string | null, SwarmOrgTreeNode[]>();
  for (const node of nodes) {
    const list = childrenByParent.get(node.parentId);
    if (list !== undefined) {
      list.push(node);
    } else {
      childrenByParent.set(node.parentId, [node]);
    }
  }

  const rows: SwarmOrgTreeNode[] = [];
  let roots = childrenByParent.get(rootParentId) ?? [];
  if (roots.length === 0 && nodes.length > 0) {
    roots = nodes.filter((n) => n.parentId === null || !nodeIds.has(n.parentId));
  }
  const stack: SwarmOrgTreeNode[] = [...roots].reverse();
  const visited = new Set<string>();

  while (stack.length > 0 && rows.length < limit) {
    const current = stack.pop();
    if (current === undefined || visited.has(current.id)) continue;
    visited.add(current.id);
    const isExpanded = explicitExpansion
      ? expandedIds.has(current.id)
      : expandedIds.has(current.id) || (expandedIds.size === 0 && current.expanded);
    rows.push(isExpanded === current.expanded ? current : { ...current, expanded: isExpanded });
    if (isExpanded) {
      const children = childrenByParent.get(current.id);
      if (children !== undefined && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i];
          if (child !== undefined) {
            stack.push(child);
          }
        }
      }
    }
  }

  const totalKnown = Math.max(totalNodeCount ?? nodes.length, nodes.length);
  return {
    rows,
    hiddenCount: Math.max(0, totalKnown - rows.length),
  };
}

function mapSocietyStatus(val: SocietyStatus): SwarmNodeState {
  if (val === "ok") return "done";
  if (val === "failed") return "failed";
  return "running";
}

function mapSocietyBoardStatus(val: SocietyBoardStatus): SwarmNodeState {
  switch (val) {
    case "ok":
      return "done";
    case "failed":
    case "abandoned":
    case "stopped":
      return "failed";
    case "paused":
    case "stopping":
      return "paused";
    case "awaiting_approval":
      return "awaiting_approval";
    case "over_budget":
    case "stalled":
      return "blocked";
    default:
      return "running";
  }
}

export function allocateComputeMix(totalAgents: number): SwarmComputeMix {
  const safe = Math.max(0, Math.floor(totalAgents));
  if (safe === 0) {
    return { arm64: 0, cloud: 0, e2b: 0, shared: 0 };
  }
  if (safe <= 16) {
    return { arm64: safe, cloud: 0, e2b: 0, shared: 0 };
  }
  const arm64 = Math.floor(safe * 0.48);
  const cloud = Math.floor(safe * 0.42);
  const e2b = Math.floor(safe * 0.08);
  const shared = Math.max(0, safe - arm64 - cloud - e2b);
  return { arm64, cloud, e2b, shared };
}

export interface ProjectSocietyTreeOptions {
  readonly swarmId?: string;
  readonly title?: string;
  readonly zoom?: SwarmZoomLevel;
  readonly modelTier?: string;
  readonly computeHost?: string;
  readonly arch?: string;
  readonly spendMicroUsd?: string;
  readonly budgetCapMicroUsd?: string;
  readonly maxVisibleNodes?: number;
}

/**
 * Elevate Omega's existing `SocietyTree` (from `foldSocietyTree` / `society/contract.ts`) into the
 * unified hyperscale `SwarmProjectionSnapshot` without losing any existing semantics.
 */
export function projectFromSocietyTree(
  tree: SocietyTree,
  options: ProjectSocietyTreeOptions = {},
): SwarmProjectionSnapshot {
  const swarmId = options.swarmId ?? tree.rootId ?? "local-society";
  const rootNode = tree.rootId !== undefined ? tree.nodes.get(tree.rootId) : undefined;
  const title = options.title ?? rootNode?.title ?? "Local Omega Swarm";
  const modelTier = options.modelTier ?? "default";
  const computeHost = options.computeHost ?? "local-mac";
  const arch = options.arch ?? process.arch;
  const provider: SwarmComputeProvider = arch === "arm64" ? "mac-arm64" : "linux-x64";

  const orgNodes: SwarmOrgTreeNode[] = [];
  const workers: SwarmWorkerRow[] = [];
  const merkleLeaves: string[] = [];

  let activeAgents = 0;
  let doneAgents = 0;
  let failedAgents = 0;

  const visit = (
    node: SocietyTreeNode,
    depth: number,
  ): { active: number; done: number; failed: number; total: number } => {
    let active = 0;
    let done = 0;
    let failed = 0;
    for (const agent of node.agents) {
      const agentState = mapSocietyStatus(agent.status);
      if (agentState === "running") active += 1;
      else if (agentState === "done") done += 1;
      else if (agentState === "failed") failed += 1;
      merkleLeaves.push(`agent:${node.id}:${agent.id}:${agent.status}:${agent.toolCount}`);
      workers.push({
        id: agent.id,
        label: agent.label,
        squadId: node.id,
        state: agentState,
        modelTier,
        computeNode: computeHost,
        arch,
        provider,
        ...(agent.activity !== undefined ? { currentTask: agent.activity } : {}),
        ...(agent.lastTool !== undefined ? { lastTool: agent.lastTool } : {}),
        toolCount: agent.toolCount,
      });
    }

    const nodeIndex = orgNodes.length;
    orgNodes.push({
      id: node.id,
      parentId: node.parentId ?? null,
      label: node.title,
      tier: depth === 0 ? "root" : depth === 1 ? "department" : "squad",
      depth,
      state: mapSocietyStatus(node.status),
      agentCount: node.agents.length,
      activeCount: active,
      doneCount: done,
      failedCount: failed,
      childCount: node.childIds.length,
      expanded: depth <= 1,
      modelTier,
      computePool: provider,
      arch,
    });

    for (const childId of node.childIds) {
      const child = tree.nodes.get(childId);
      if (child !== undefined) {
        const sub = visit(child, depth + 1);
        active += sub.active;
        done += sub.done;
        failed += sub.failed;
      }
    }

    const total = active + done + failed;
    const existing = orgNodes[nodeIndex];
    if (existing !== undefined) {
      orgNodes[nodeIndex] = {
        ...existing,
        agentCount: Math.max(existing.agentCount, total),
        activeCount: active,
        doneCount: done,
        failedCount: failed,
      };
    }
    merkleLeaves.push(`node:${node.id}:${node.status}:${total}`);
    return { active, done, failed, total };
  };

  if (rootNode !== undefined) {
    const totals = visit(rootNode, 0);
    activeAgents = totals.active;
    doneAgents = totals.done;
    failedAgents = totals.failed;
  }

  const totalAgents = Math.max(tree.totalAgents, activeAgents + doneAgents + failedAgents);
  const unverifiedCount = tree.unverified?.length ?? 0;
  const verifiedLeaves = Math.max(0, merkleLeaves.length - unverifiedCount);
  const passedAgents = Math.max(0, totalAgents - failedAgents - unverifiedCount);
  const proofPassPct =
    totalAgents === 0
      ? 0
      : Math.max(0, Math.min(100, Math.round((passedAgents / totalAgents) * 1000) / 10));

  const messages: SwarmBoardMessage[] = (tree.messages ?? []).map((msg, idx) => {
    const seq = idx + 1;
    const timestamp =
      msg.at !== undefined ? new Date(msg.at).toISOString() : "1970-01-01T00:00:00.000Z";
    const text = `@${msg.to} ${msg.content}`;
    const leaf = computeMerkleRootHex([`msg:${seq}:${msg.from}:${text}`]).slice(0, 12);
    merkleLeaves.push(`msg:${seq}:${msg.from}:${msg.to}`);
    return {
      seq,
      author: msg.from,
      squadId: swarmId,
      text,
      mentions: extractMentions(text),
      badges: extractBoardBadges(text),
      timestamp,
      nodeHost: computeHost,
      arch,
      merkleLeafHash: leaf,
    };
  });

  const activeLeases = tree.regionLeases?.active ?? 0;
  const leaseConflicts = tree.regionLeases?.conflicts ?? 0;
  const leases: SwarmFileLeaseRow[] =
    activeLeases > 0
      ? [
          {
            leaseId: `lease:${swarmId}:active`,
            holderId: workers[0]?.id ?? "coordinator",
            pathPattern: "workspace/**",
            mode: "exclusive",
            conflictCount: leaseConflicts,
          },
        ]
      : [];

  const ribbonState: SwarmCommandRibbon["state"] =
    activeAgents > 0 ? "running" : totalAgents > 0 ? "completed" : "idle";

  const visibleCap = options.maxVisibleNodes ?? 64;
  const merkleProof = buildMerkleProofBadge(
    merkleLeaves,
    Math.min(merkleLeaves.length, verifiedLeaves + messages.length),
  );

  return {
    protocol: SWARM_PROJECTION_PROTOCOL,
    zoom: options.zoom ?? 1,
    ribbon: {
      swarmId,
      title,
      state: ribbonState,
      totalAgents,
      activeAgents,
      doneAgents,
      failedAgents,
      computeMix: allocateComputeMix(totalAgents),
      spendMicroUsd: options.spendMicroUsd ?? "0",
      budgetCapMicroUsd: options.budgetCapMicroUsd ?? "0",
      proofPassPct,
      activeLeases,
      leaseConflicts,
      merkleProof,
    },
    tree: {
      nodes: orgNodes.slice(0, visibleCap),
      totalNodeCount: orgNodes.length,
      visibleCap,
      truncated: orgNodes.length > visibleCap,
      parentId: null,
    },
    board: {
      squadId: swarmId,
      squadLabel: title,
      messages,
      workers,
      leases,
      totalMessages: messages.length,
      lastSeq: messages.length,
    },
    computeNodes: [
      {
        nodeId: `node:${computeHost}`,
        label: computeHost,
        arch,
        provider,
        health: "online",
        activeAgents,
        maxAgents: Math.max(16, activeAgents),
      },
    ],
    cursor: messages.length,
  };
}

export interface ProjectSocietyBoardOptions {
  readonly swarmId?: string;
  readonly title?: string;
  readonly zoom?: SwarmZoomLevel;
  readonly modelTier?: string;
}

function deriveNodeState(active: number, failed: number, completed: number): SwarmNodeState {
  if (active > 0) return "running";
  if (failed > 0) return "failed";
  if (completed > 0) return "done";
  return "idle";
}

function inferProviderFromPlacement(placement: string, arch: string): SwarmComputeProvider {
  if (placement.includes("e2b")) return "e2b";
  if (placement.includes("cloud")) return "cloud";
  return arch === "arm64" ? "mac-arm64" : "linux-x64";
}

function boardLineBadgePrefix(kind: string): string {
  if (kind === "approval") return "[HITL] ";
  if (kind === "completed") return "[done] ";
  return "";
}

/**
 * Elevate `@omega/studio-protocol`'s `SocietyBoardView` (used by `SocietyWatchOverlay`) into the
 * unified hyperscale `SwarmProjectionSnapshot`.
 */
export function projectFromSocietyBoard(
  view: SocietyBoardView,
  options: ProjectSocietyBoardOptions = {},
): SwarmProjectionSnapshot {
  const swarmId = options.swarmId ?? "society-board";
  const title = options.title ?? "Active Omega Society Board";
  const modelTier = options.modelTier ?? "default";
  const totalAgents = view.totals.members;
  const doneAgents = view.totals.done;
  const failedAgents = view.totals.failed;
  const activeAgents = Math.max(0, totalAgents - doneAgents - failedAgents);

  const rootState = deriveNodeState(activeAgents, failedAgents, totalAgents);

  const nodes: SwarmOrgTreeNode[] = [
    {
      id: swarmId,
      parentId: null,
      label: title,
      tier: "root",
      depth: 0,
      state: rootState,
      agentCount: totalAgents,
      activeCount: activeAgents,
      doneCount: doneAgents,
      failedCount: failedAgents,
      childCount: view.rollups.byNode.length,
      expanded: true,
      modelTier,
    },
  ];

  const merkleLeaves: string[] = [];
  for (const rollup of view.rollups.byNode) {
    const done = rollup.statuses.ok ?? 0;
    const failed = (rollup.statuses.failed ?? 0) + (rollup.statuses.abandoned ?? 0);
    const running = rollup.statuses.running ?? 0;
    nodes.push({
      id: `node:${rollup.key}`,
      parentId: swarmId,
      label: rollup.key,
      tier: "squad",
      depth: 1,
      state: running > 0 ? "running" : failed > 0 ? "failed" : "done",
      agentCount: rollup.total,
      activeCount: running,
      doneCount: done,
      failedCount: failed,
      childCount: 0,
      expanded: false,
      modelTier,
    });
    merkleLeaves.push(`rollup:${rollup.key}:${rollup.total}:${done}:${failed}`);
  }

  const workers: SwarmWorkerRow[] = view.rows.map((member: SocietyBoardMember) => {
    const placement = member.placement ?? "local";
    const arch = placement.includes("arm64") ? "arm64" : process.arch;
    const provider = inferProviderFromPlacement(placement, arch);
    const latestLine = member.lines[member.lines.length - 1];
    const currentTask = member.task !== null ? member.task : latestLine?.text;
    merkleLeaves.push(`member:${member.id}:${member.status}:${member.spend.tokens}`);
    return {
      id: member.id,
      label: member.role ?? member.id,
      squadId: member.nodeId,
      state: mapSocietyBoardStatus(member.status),
      modelTier,
      computeNode: placement,
      arch,
      provider,
      ...(currentTask !== undefined ? { currentTask } : {}),
      toolCount: member.lines.length,
      spendMicroUsd: usdToMicroUsdString(member.spend.usd),
    };
  });

  const messages: SwarmBoardMessage[] = [];
  let seq = 0;
  for (const member of view.rows) {
    for (const line of member.lines) {
      seq += 1;
      const badgePrefix = boardLineBadgePrefix(line.kind);
      const text = `${badgePrefix}${line.text}`;
      messages.push({
        seq,
        author: member.role ?? member.id,
        squadId: member.nodeId,
        text,
        mentions: extractMentions(text),
        badges: extractBoardBadges(text),
        timestamp: line.at,
        ...(member.placement !== null ? { nodeHost: member.placement } : {}),
      });
    }
  }

  const rawPct =
    totalAgents === 0 ? 100 : Math.round(((totalAgents - failedAgents) / totalAgents) * 1000) / 10;
  const proofPassPct = Math.max(0, Math.min(100, rawPct));
  const capMicro =
    view.totals.spendCapUsd !== null ? usdToMicroUsdString(view.totals.spendCapUsd) : "0";
  const merkleVerified = Math.max(0, merkleLeaves.length - failedAgents);

  return {
    protocol: SWARM_PROJECTION_PROTOCOL,
    zoom: options.zoom ?? 2,
    ribbon: {
      swarmId,
      title,
      state: activeAgents > 0 ? "running" : totalAgents > 0 ? "completed" : "idle",
      totalAgents,
      activeAgents,
      doneAgents,
      failedAgents,
      computeMix: allocateComputeMix(totalAgents),
      spendMicroUsd: usdToMicroUsdString(view.totals.usd),
      budgetCapMicroUsd: capMicro,
      proofPassPct,
      activeLeases: 0,
      leaseConflicts: 0,
      merkleProof: buildMerkleProofBadge(merkleLeaves, merkleVerified),
    },
    tree: {
      nodes,
      totalNodeCount: nodes.length,
      visibleCap: Math.max(32, nodes.length),
      truncated: false,
      parentId: null,
    },
    board: {
      squadId: swarmId,
      squadLabel: title,
      messages,
      workers,
      leases: [],
      totalMessages: messages.length,
      lastSeq: messages.length,
    },
    computeNodes: [
      {
        nodeId: "node:local",
        label: "local-host",
        arch: process.arch,
        provider: process.arch === "arm64" ? "mac-arm64" : "linux-x64",
        health: "online",
        activeAgents,
        maxAgents: Math.max(16, activeAgents),
      },
    ],
    cursor: messages.length,
  };
}

/** Elevate a local chat session's `SocietyLaneTreeSummary` into a live `SwarmProjectionSnapshot`. */
export function projectFromSocietyLaneSummary(
  summary: SocietyLaneTreeSummary | undefined,
  options: { readonly swarmId?: string; readonly title?: string; readonly modelTier?: string } = {},
): SwarmProjectionSnapshot {
  const swarmId = options.swarmId ?? "chat-swarm";
  const title = options.title ?? "Omega Chat Swarm";
  const totalAgents = summary?.total ?? 0;
  const activeAgents = summary?.running ?? 0;
  const doneAgents = summary?.succeeded ?? 0;
  const failedAgents = summary?.failed ?? 0;
  const leaves =
    totalAgents > 0
      ? [
          `lanes:total=${totalAgents}`,
          `lanes:running=${activeAgents}`,
          `lanes:done=${doneAgents}`,
          `lanes:failed=${failedAgents}`,
        ]
      : [`idle:${swarmId}`];

  const laneState = deriveNodeState(activeAgents, failedAgents, doneAgents);

  const rootNode: SwarmOrgTreeNode = {
    id: swarmId,
    parentId: null,
    label: title,
    tier: "root",
    depth: 0,
    state: laneState,
    agentCount: totalAgents,
    activeCount: activeAgents,
    doneCount: doneAgents,
    failedCount: failedAgents,
    childCount: summary?.nodes ?? 0,
    expanded: true,
    ...(options.modelTier !== undefined ? { modelTier: options.modelTier } : {}),
    computePool: process.arch === "arm64" ? "mac-arm64" : "linux-x64",
    arch: process.arch,
  };

  const lanePct =
    totalAgents === 0 ? 100 : Math.round(((totalAgents - failedAgents) / totalAgents) * 1000) / 10;
  const proofPassPct = Math.max(0, Math.min(100, lanePct));

  return {
    protocol: SWARM_PROJECTION_PROTOCOL,
    zoom: 0,
    ribbon: {
      swarmId,
      title,
      state: activeAgents > 0 ? "running" : totalAgents > 0 ? "completed" : "idle",
      totalAgents,
      activeAgents,
      doneAgents,
      failedAgents,
      computeMix: allocateComputeMix(totalAgents),
      spendMicroUsd: "0",
      budgetCapMicroUsd: "0",
      proofPassPct,
      activeLeases: 0,
      leaseConflicts: 0,
      merkleProof: buildMerkleProofBadge(leaves, leaves.length - (summary?.degraded ? 1 : 0)),
    },
    tree: {
      nodes: [rootNode],
      totalNodeCount: Math.max(1, summary?.nodes ?? 1),
      visibleCap: 32,
      truncated: false,
      parentId: null,
    },
    board: {
      squadId: swarmId,
      squadLabel: title,
      messages: [],
      workers: [],
      leases: [],
      totalMessages: 0,
      lastSeq: 0,
    },
    computeNodes: [
      {
        nodeId: "node:local",
        label: "local-host",
        arch: process.arch,
        provider: process.arch === "arm64" ? "mac-arm64" : "linux-x64",
        health: "online",
        activeAgents,
        maxAgents: 32,
      },
    ],
    cursor: 0,
  };
}

export interface HyperscaleRollupOptions {
  readonly swarmId?: string;
  readonly title?: string;
  readonly totalAgents?: number;
  readonly departmentCount?: number;
  readonly squadsPerDepartment?: number;
  readonly budgetCapMicroUsd?: string;
  readonly zoom?: SwarmZoomLevel;
}

/**
 * Deterministic O(visible) hyperscale rollup fixture builder (supports 1,000,000+ agents in <1ms)
 * for `/swarm tree --scale 1000000`, offline previews, and deterministic TUI render tests.
 */
export function createHyperscaleRollupProjection(
  options: HyperscaleRollupOptions = {},
): SwarmProjectionSnapshot {
  const swarmId = options.swarmId ?? "swarm-hyperscale-1m";
  const title = options.title ?? "Hyperscale Engineering Fabric";
  const requested = Math.floor(options.totalAgents ?? 1_000_000);
  const totalAgents = Math.max(1, Math.min(10_000_000, requested));
  const deptCount = Math.max(1, Math.min(16, Math.floor(options.departmentCount ?? 8)));
  const squadsPerDept = Math.max(1, Math.min(16, Math.floor(options.squadsPerDepartment ?? 4)));

  const deptNames = [
    "platform-core",
    "runtime-mesh",
    "verification-proofs",
    "security-hardening",
    "data-storage",
    "developer-cli",
    "console-ui",
    "benchmark-evals",
    "mcp-connectors",
    "compiler-opt",
    "release-eng",
    "observability",
    "memory-graph",
    "scheduler-fleet",
    "sandbox-e2b",
    "edge-gateway",
  ];
  const pools = ["mac-arm64", "cloud", "e2b", "shared"] as const;
  const arches = ["arm64", "arm64", "x64", "arm64"] as const;
  const modelTiers = ["frontier", "balanced", "fast", "verifier"] as const;

  const doneAgents = Math.floor(totalAgents * 0.62);
  const failedAgents = Math.floor(totalAgents * 0.002);
  const activeAgents = Math.max(0, totalAgents - doneAgents - failedAgents);
  const spendMicro = (BigInt(totalAgents) * 145n).toString();
  const budgetCapMicro = options.budgetCapMicroUsd ?? (BigInt(totalAgents) * 500n).toString();
  const computeMix = allocateComputeMix(totalAgents);

  const nodes: SwarmOrgTreeNode[] = [
    {
      id: "root",
      parentId: null,
      label: title,
      tier: "root",
      depth: 0,
      state: "running",
      agentCount: totalAgents,
      activeCount: activeAgents,
      doneCount: doneAgents,
      failedCount: failedAgents,
      childCount: deptCount,
      expanded: true,
      modelTier: "orchestrator",
      computePool: "heterogeneous",
      arch: "arm64+x64",
      spendMicroUsd: spendMicro,
      proofPassPct: 99.8,
    },
  ];

  const leaves: string[] = [`root:${swarmId}:${totalAgents}:${doneAgents}:${failedAgents}`];
  const basePerDept = Math.floor(totalAgents / deptCount);
  let remainingAgents = totalAgents;

  for (let d = 0; d < deptCount; d += 1) {
    const deptAgents = d === deptCount - 1 ? remainingAgents : basePerDept;
    remainingAgents -= deptAgents;
    const deptDone = Math.floor(deptAgents * 0.62);
    const deptFailed = Math.floor(deptAgents * 0.002);
    const deptActive = Math.max(0, deptAgents - deptDone - deptFailed);
    const deptId = `dept-${d + 1}`;
    const deptLabel = deptNames[d] ?? `department-${d + 1}`;
    const pool = pools[d % pools.length] ?? "cloud";
    const arch = arches[d % arches.length] ?? "arm64";
    const tier = modelTiers[d % modelTiers.length] ?? "balanced";

    nodes.push({
      id: deptId,
      parentId: "root",
      label: deptLabel,
      tier: "department",
      depth: 1,
      state: deptActive > 0 ? "running" : "done",
      agentCount: deptAgents,
      activeCount: deptActive,
      doneCount: deptDone,
      failedCount: deptFailed,
      childCount: squadsPerDept,
      expanded: d === 0,
      modelTier: tier,
      computePool: pool,
      arch,
      spendMicroUsd: (BigInt(deptAgents) * 145n).toString(),
      proofPassPct: 99.8,
    });
    leaves.push(`${deptId}:${deptLabel}:${deptAgents}`);

    const basePerSquad = Math.floor(deptAgents / squadsPerDept);
    let deptRem = deptAgents;
    for (let s = 0; s < squadsPerDept; s += 1) {
      const sqAgents = s === squadsPerDept - 1 ? deptRem : basePerSquad;
      deptRem -= sqAgents;
      const sqDone = Math.floor(sqAgents * 0.62);
      const sqFailed = Math.floor(sqAgents * 0.002);
      const sqActive = Math.max(0, sqAgents - sqDone - sqFailed);
      const sqId = `${deptId}-sq-${s + 1}`;
      nodes.push({
        id: sqId,
        parentId: deptId,
        label: `${deptLabel}/squad-${s + 1}`,
        tier: "squad",
        depth: 2,
        state: sqActive > 0 ? "running" : "done",
        agentCount: sqAgents,
        activeCount: sqActive,
        doneCount: sqDone,
        failedCount: sqFailed,
        childCount: Math.max(0, sqAgents),
        expanded: false,
        modelTier: tier,
        computePool: pool,
        arch,
        spendMicroUsd: (BigInt(sqAgents) * 145n).toString(),
        proofPassPct: 99.8,
      });
      leaves.push(`${sqId}:${sqAgents}`);
    }
  }

  const merkleProof = buildMerkleProofBadge(leaves, leaves.length, "2026-12-26T00:00:00.000Z");
  const sampleMessages: SwarmBoardMessage[] = [
    {
      seq: 1,
      author: "coordinator",
      squadId: "dept-1-sq-1",
      text: "@verifier-1 @builder-1 [handover] Partitioned platform-core leases across 4 ARM64 squads.",
      mentions: ["@verifier-1", "@builder-1"],
      badges: ["handover"],
      timestamp: "2026-12-26T00:00:01.000Z",
      nodeHost: "mac-m4-01",
      arch: "arm64",
      merkleLeafHash: merkleProof.shortRoot,
    },
    {
      seq: 2,
      author: "builder-1",
      squadId: "dept-1-sq-1",
      text: "@verifier-1 [done] Landed fractal rollup reducer; 0 lease conflicts.",
      mentions: ["@verifier-1"],
      badges: ["done"],
      timestamp: "2026-12-26T00:00:04.000Z",
      nodeHost: "e2b-sand-14",
      arch: "x64",
      merkleLeafHash: computeMerkleRootHex(["msg:2:builder-1"]).slice(0, 12),
    },
    {
      seq: 3,
      author: "verifier-1",
      squadId: "dept-1-sq-1",
      text: "@coordinator [VERIFIED PASS] Merkle root verified across all rolled-up shards.",
      mentions: ["@coordinator"],
      badges: ["verified_pass"],
      timestamp: "2026-12-26T00:00:07.000Z",
      nodeHost: "cloud-arm-07",
      arch: "arm64",
      merkleLeafHash: computeMerkleRootHex(["msg:3:verifier-1"]).slice(0, 12),
    },
  ];

  const sampleWorkers: SwarmWorkerRow[] = [
    {
      id: "builder-1",
      label: "builder-1",
      squadId: "dept-1-sq-1",
      state: "done",
      modelTier: "frontier",
      computeNode: "mac-m4-01",
      arch: "arm64",
      provider: "mac-arm64",
      currentTask: "fractal rollup reducer",
      lastTool: "write_file",
      toolCount: 14,
      spendMicroUsd: "840000",
    },
    {
      id: "verifier-1",
      label: "verifier-1",
      squadId: "dept-1-sq-1",
      state: "running",
      modelTier: "verifier",
      computeNode: "cloud-arm-07",
      arch: "arm64",
      provider: "cloud",
      currentTask: "merkle leaf verification",
      lastTool: "verify_proof",
      toolCount: 9,
      spendMicroUsd: "420000",
    },
    {
      id: "sandbox-runner-1",
      label: "sandbox-runner-1",
      squadId: "dept-1-sq-1",
      state: "running",
      modelTier: "fast",
      computeNode: "e2b-sand-14",
      arch: "x64",
      provider: "e2b",
      currentTask: "isolated test replay",
      lastTool: "run_sandbox",
      toolCount: 22,
      spendMicroUsd: "195000",
    },
  ];

  const sampleLeases: SwarmFileLeaseRow[] = [
    {
      leaseId: "lease-01",
      holderId: "builder-1",
      pathPattern: "packages/cli/src/chat/tui/**",
      mode: "exclusive",
      conflictCount: 0,
    },
    {
      leaseId: "lease-02",
      holderId: "verifier-1",
      pathPattern: "packages/swarm/src/merkle/**",
      mode: "shared",
      conflictCount: 0,
    },
  ];

  const computeNodes: SwarmComputeNodeRow[] = [
    {
      nodeId: "node-mac-m4-01",
      label: "mac-m4-01",
      arch: "arm64",
      provider: "mac-arm64",
      health: "online",
      activeAgents: computeMix.arm64,
      maxAgents: Math.max(computeMix.arm64, 500_000),
      ramGb: 128,
      cpuCores: 16,
      zone: "local",
    },
    {
      nodeId: "node-cloud-arm-07",
      label: "cloud-arm-07",
      arch: "arm64",
      provider: "cloud",
      health: "online",
      activeAgents: computeMix.cloud,
      maxAgents: Math.max(computeMix.cloud, 500_000),
      ramGb: 512,
      cpuCores: 128,
      zone: "us-west-2",
    },
    {
      nodeId: "node-e2b-sand-14",
      label: "e2b-sand-14",
      arch: "x64",
      provider: "e2b",
      health: "online",
      activeAgents: computeMix.e2b,
      maxAgents: Math.max(computeMix.e2b, 100_000),
      ramGb: 256,
      cpuCores: 64,
      zone: "e2b-us",
    },
    {
      nodeId: "node-shared-pool-01",
      label: "shared-pool-01",
      arch: "arm64",
      provider: "shared",
      health: "online",
      activeAgents: computeMix.shared,
      maxAgents: Math.max(computeMix.shared, 50_000),
      ramGb: 64,
      cpuCores: 32,
      zone: "shared",
    },
  ];

  return {
    protocol: SWARM_PROJECTION_PROTOCOL,
    zoom: options.zoom ?? 1,
    ribbon: {
      swarmId,
      title,
      state: "running",
      totalAgents,
      activeAgents,
      doneAgents,
      failedAgents,
      computeMix,
      spendMicroUsd: spendMicro,
      budgetCapMicroUsd: budgetCapMicro,
      proofPassPct: 99.8,
      activeLeases: sampleLeases.length,
      leaseConflicts: 0,
      merkleProof,
      updatedAt: "2026-12-26T00:00:07.000Z",
    },
    tree: {
      nodes,
      totalNodeCount: totalAgents,
      visibleCap: nodes.length,
      truncated: totalAgents > nodes.length,
      parentId: null,
    },
    board: {
      squadId: "dept-1-sq-1",
      squadLabel: "platform-core/squad-1",
      messages: sampleMessages,
      workers: sampleWorkers,
      leases: sampleLeases,
      totalMessages: sampleMessages.length,
      lastSeq: sampleMessages.length,
    },
    computeNodes,
    cursor: sampleMessages.length,
  };
}

function mergeRibbonDelta(
  current: SwarmCommandRibbon,
  delta: SwarmRibbonDelta,
): SwarmCommandRibbon {
  const updatedAt = delta.updatedAt ?? current.updatedAt;
  return {
    swarmId: current.swarmId,
    title: delta.title ?? current.title,
    state: delta.state ?? current.state,
    totalAgents: delta.totalAgents ?? current.totalAgents,
    activeAgents: delta.activeAgents ?? current.activeAgents,
    doneAgents: delta.doneAgents ?? current.doneAgents,
    failedAgents: delta.failedAgents ?? current.failedAgents,
    computeMix: delta.computeMix ?? current.computeMix,
    spendMicroUsd: delta.spendMicroUsd ?? current.spendMicroUsd,
    budgetCapMicroUsd: delta.budgetCapMicroUsd ?? current.budgetCapMicroUsd,
    proofPassPct: delta.proofPassPct ?? current.proofPassPct,
    activeLeases: delta.activeLeases ?? current.activeLeases,
    leaseConflicts: delta.leaseConflicts ?? current.leaseConflicts,
    merkleProof: delta.merkleProof ?? current.merkleProof,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

const MAX_BOARD_MESSAGES = 500;
const MAX_TREE_NODES = 2_048;
const MAX_WORKERS = 512;
const MAX_LEASES = 512;
const MAX_NODE_DEPTH = 32;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_STREAM_IDLE_MS = 45_000;
const DEFAULT_STREAM_RECONNECT_MS = 500;
const DEFAULT_STREAM_MAX_RECONNECTS = 3;

export class InvalidSwarmFabricResponseError extends Error {
  override readonly name = "InvalidSwarmFabricResponseError";
}

function cleanRemoteText(raw: string): string {
  const stripped = sanitizeExternalTerminalText(raw);
  return replaceControlCharsWithSpaces(stripped).trim();
}

function clampDepth(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(MAX_NODE_DEPTH, Math.floor(raw)));
}

function clampPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, raw));
}

function sanitizeMicroUsdString(raw: unknown): string {
  if (typeof raw === "bigint") return raw < 0n ? "0" : raw.toString();
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? BigInt(Math.round(raw)).toString() : "0";
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (/^\d+$/u.test(t)) return t;
  }
  return "0";
}

function deriveComputeMixFromNodes(
  nodes: readonly SwarmOrgTreeNode[],
  totalAgents: number,
): SwarmComputeMix {
  if (nodes.length === 0) {
    return { arm64: 0, cloud: 0, e2b: 0, shared: Math.max(0, totalAgents) };
  }
  let arm64 = 0;
  let cloud = 0;
  let e2b = 0;
  let shared = 0;
  for (const node of nodes) {
    if (node.depth === 0 && nodes.length > 1) continue;
    const weight = Math.max(1, node.agentCount);
    const provider = normalizeSwarmProvider(node.computePool, undefined, node.arch);
    if (provider === "mac-arm64" || provider === "linux-arm64") arm64 += weight;
    else if (provider === "e2b") e2b += weight;
    else if (provider === "cloud" || provider === "daytona") cloud += weight;
    else shared += weight;
  }
  const counted = arm64 + cloud + e2b + shared;
  if (counted === 0) {
    const root = nodes[0];
    const provider = normalizeSwarmProvider(root?.computePool, undefined, root?.arch);
    const safeTotal = Math.max(0, totalAgents);
    if (provider === "mac-arm64" || provider === "linux-arm64") {
      return { arm64: safeTotal, cloud: 0, e2b: 0, shared: 0 };
    }
    if (provider === "e2b") return { arm64: 0, cloud: 0, e2b: safeTotal, shared: 0 };
    if (provider === "cloud" || provider === "daytona") {
      return { arm64: 0, cloud: safeTotal, e2b: 0, shared: 0 };
    }
    return { arm64: 0, cloud: 0, e2b: 0, shared: safeTotal };
  }
  return { arm64, cloud, e2b, shared };
}

/** Merge list-level summary ribbon metadata onto a tree projection snapshot cleanly. */
export function mergeRibbonMetadata(
  snapshot: SwarmProjectionSnapshot,
  summary: SwarmCommandRibbon | undefined,
): SwarmProjectionSnapshot {
  if (summary === undefined) return snapshot;
  const r = snapshot.ribbon;
  const useSummaryTitle = r.title === r.swarmId && summary.title.length > 0;
  const useSummaryState = r.state === "idle" && summary.state !== "idle";
  const useSummaryLeases = r.activeLeases === 0 && summary.activeLeases > 0;
  const useSummaryProof =
    r.merkleProof.leafCount === 0 && summary.merkleProof.leafCount > 0
      ? summary.merkleProof
      : r.merkleProof;
  return {
    ...snapshot,
    ribbon: {
      ...r,
      title: useSummaryTitle ? summary.title : r.title,
      state: useSummaryState ? summary.state : r.state,
      activeLeases: useSummaryLeases ? summary.activeLeases : r.activeLeases,
      leaseConflicts: useSummaryLeases ? summary.leaseConflicts : r.leaseConflicts,
      merkleProof: useSummaryProof,
    },
  };
}

/** Pure immutable SSE projection reducer. */
export function applySwarmProjectionEvent(
  current: SwarmProjectionSnapshot,
  evt: SwarmProjectionStreamEvent,
): SwarmProjectionSnapshot {
  if (evt.type === "snapshot") {
    const incoming = evt.snapshot;
    const sameSwarm = incoming.ribbon.swarmId === current.ribbon.swarmId;
    const keepBoard =
      sameSwarm && incoming.board.messages.length === 0 && current.board.messages.length > 0;
    const keepWorkers =
      sameSwarm && incoming.board.workers.length === 0 && current.board.workers.length > 0;
    const keepLeases =
      sameSwarm && incoming.board.leases.length === 0 && current.board.leases.length > 0;
    const merged = mergeRibbonMetadata(incoming, sameSwarm ? current.ribbon : undefined);
    return {
      ...merged,
      cursor: Math.max(current.cursor, incoming.cursor),
      board: {
        ...merged.board,
        messages: keepBoard ? current.board.messages : merged.board.messages,
        totalMessages: keepBoard
          ? Math.max(current.board.totalMessages, merged.board.totalMessages)
          : merged.board.totalMessages,
        lastSeq: keepBoard
          ? Math.max(current.board.lastSeq, merged.board.lastSeq)
          : merged.board.lastSeq,
        workers: keepWorkers ? current.board.workers : merged.board.workers,
        leases: keepLeases ? current.board.leases : merged.board.leases,
      },
    };
  }
  const cursor = Math.max(current.cursor, evt.cursor);
  switch (evt.type) {
    case "ribbon.delta":
      return {
        ...current,
        cursor,
        ribbon: mergeRibbonDelta(current.ribbon, evt.ribbon),
      };
    case "tree.upsert": {
      const idx = current.tree.nodes.findIndex((n) => n.id === evt.node.id);
      const nextNodes = (
        idx >= 0
          ? [...current.tree.nodes.slice(0, idx), evt.node, ...current.tree.nodes.slice(idx + 1)]
          : [...current.tree.nodes, evt.node]
      ).slice(0, MAX_TREE_NODES);
      return {
        ...current,
        cursor,
        tree: {
          ...current.tree,
          nodes: nextNodes,
          totalNodeCount: Math.max(current.tree.totalNodeCount, nextNodes.length),
        },
      };
    }
    case "board.message": {
      const incoming = evt.message;
      const isActivity = incoming.text.startsWith("[mcp:");
      const existsIdx = current.board.messages.findIndex(
        (m) =>
          m.seq === incoming.seq &&
          (isActivity ? m.text.startsWith("[mcp:") : !m.text.startsWith("[mcp:")),
      );
      const nextMessages = (
        existsIdx >= 0
          ? [
              ...current.board.messages.slice(0, existsIdx),
              incoming,
              ...current.board.messages.slice(existsIdx + 1),
            ]
          : [...current.board.messages, incoming].sort((a, b) => a.seq - b.seq)
      ).slice(-MAX_BOARD_MESSAGES);
      const lastSeq = Math.max(current.board.lastSeq, incoming.seq);
      return {
        ...current,
        cursor,
        board: {
          ...current.board,
          messages: nextMessages,
          totalMessages: Math.max(current.board.totalMessages, nextMessages.length),
          lastSeq,
        },
      };
    }
    case "worker.upsert": {
      const prevWorkers = current.board.workers;
      const idx = prevWorkers.findIndex((w) => w.id === evt.worker.id);
      const nextWorkers = (
        idx >= 0
          ? [...prevWorkers.slice(0, idx), evt.worker, ...prevWorkers.slice(idx + 1)]
          : [...prevWorkers, evt.worker]
      ).slice(0, MAX_WORKERS);
      return {
        ...current,
        cursor,
        board: {
          ...current.board,
          workers: nextWorkers,
        },
      };
    }
    case "lease.upsert": {
      const prevLeases = current.board.leases;
      const idx = prevLeases.findIndex((l) => l.leaseId === evt.lease.leaseId);
      const nextLeases = (
        idx >= 0
          ? [...prevLeases.slice(0, idx), evt.lease, ...prevLeases.slice(idx + 1)]
          : [...prevLeases, evt.lease]
      ).slice(0, MAX_LEASES);
      const leaseConflicts = nextLeases.reduce((acc, row) => acc + row.conflictCount, 0);
      return {
        ...current,
        cursor,
        ribbon: {
          ...current.ribbon,
          activeLeases: nextLeases.length,
          leaseConflicts,
        },
        board: {
          ...current.board,
          leases: nextLeases,
        },
      };
    }
    case "merkle.verified":
      return {
        ...current,
        cursor,
        ribbon: {
          ...current.ribbon,
          merkleProof: evt.merkleProof,
        },
      };
    default:
      return current;
  }
}

/** Parse one or more SSE frames (`event: ...\ndata: {...}\n\n`) into typed projection events. */
function normalizeSwarmNodeState(raw: unknown): SwarmNodeState {
  if (raw === "working" || raw === "spawning" || raw === "verifying" || raw === "running") {
    return "running";
  }
  if (raw === "completed" || raw === "done") return "done";
  if (raw === "failed" || raw === "halted") return "failed";
  if (raw === "paused") return "paused";
  if (raw === "blocked") return "blocked";
  if (raw === "awaiting_approval") return "awaiting_approval";
  return "idle";
}

function normalizeSwarmLifecycleState(raw: unknown): SwarmCommandRibbon["state"] {
  if (raw === "running" || raw === "paused" || raw === "completed" || raw === "halted") {
    return raw;
  }
  return "idle";
}

function normalizeSwarmTier(role: unknown, depth: number): SwarmOrgTreeNode["tier"] {
  if (depth === 0 || role === "coordinator") return "root";
  if (role === "department_lead") return "department";
  if (role === "squad_lead") return "squad";
  if (role === "worker" || role === "verifier" || role === "reviewer" || role === "merger") {
    return "worker";
  }
  return depth === 1 ? "department" : depth === 2 ? "squad" : "role";
}

function normalizeSwarmBadges(raw: unknown): readonly SwarmBoardBadge[] {
  if (!Array.isArray(raw)) return [];
  const out: SwarmBoardBadge[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const lowered = item.toLowerCase();
    if (lowered === "done" || lowered === "[done]") out.push("done");
    else if (lowered === "verified_pass" || lowered === "[verified pass]") {
      out.push("verified_pass");
    } else if (lowered === "hitl" || lowered === "[hitl]") out.push("hitl");
    else if (lowered === "blocked" || lowered === "[blocked]") out.push("blocked");
    else if (lowered === "handover" || lowered === "[handover]") out.push("handover");
    else if (lowered === "fork" || lowered === "[fork]") out.push("fork");
    else if (lowered === "evolve" || lowered === "[evolved]" || lowered === "[evolve]") {
      out.push("evolve");
    } else if (lowered === "race" || lowered === "[race-winner]" || lowered === "[race]") {
      out.push("race");
    }
  }
  return out;
}

function normalizeSwarmProvider(
  runtime: unknown,
  os: unknown,
  arch: unknown,
): SwarmComputeProvider {
  if (runtime === "e2b") return "e2b";
  if (runtime === "daytona") return "daytona";
  if (runtime === "modal" || runtime === "k8s" || runtime === "gvisor" || runtime === "docker") {
    return "cloud";
  }
  if (os === "darwin" && (arch === "arm64" || arch === "aarch64")) return "mac-arm64";
  if (arch === "arm64" || arch === "aarch64") return "linux-arm64";
  if (runtime === "local") return "linux-x64";
  return "shared";
}

function readNum(obj: object, key: string, fallback = 0): number {
  const v = ownField(obj, key);
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function readOptNum(obj: object, key: string): number | undefined {
  const v = ownField(obj, key);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function readStr(obj: object, key: string, fallback = ""): string {
  const v = ownField(obj, key);
  return typeof v === "string" ? cleanRemoteText(v) : fallback;
}

function readObj(obj: object, key: string): object | undefined {
  const v = ownField(obj, key);
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
}

function normalizeMerkleBadge(raw: unknown): SwarmMerkleProofBadge {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const rootHash = readStr(raw, "rootHash");
    const shortRoot =
      readStr(raw, "shortRoot") || (rootHash.length > 0 ? rootHash.slice(0, 12) : "—");
    const leafCount = Math.max(0, Math.floor(readNum(raw, "leafCount", 0)));
    const verifiedCountRaw = readOptNum(raw, "verifiedCount");
    const verifiedFlag = ownField(raw, "verified") === true && rootHash.length > 0;
    const verifiedCount =
      verifiedCountRaw !== undefined
        ? Math.max(0, Math.min(leafCount, Math.floor(verifiedCountRaw)))
        : verifiedFlag
          ? leafCount
          : 0;
    const lastVerifiedAt =
      readStr(raw, "lastVerifiedAt") || readStr(raw, "generatedAt") || undefined;
    return {
      rootHash,
      shortRoot,
      leafCount,
      verifiedCount,
      verified: verifiedFlag,
      algorithm: "sha256-merkle-v1",
      ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
    };
  }
  return {
    rootHash: "",
    shortRoot: "—",
    leafCount: 0,
    verifiedCount: 0,
    verified: false,
    algorithm: "sha256-merkle-v1",
  };
}

function normalizeComputeMix(raw: object): SwarmComputeMix {
  return {
    arm64: Math.max(0, Math.floor(readNum(raw, "arm64", 0))),
    cloud: Math.max(0, Math.floor(readNum(raw, "cloud", 0))),
    e2b: Math.max(0, Math.floor(readNum(raw, "e2b", 0))),
    shared: Math.max(0, Math.floor(readNum(raw, "shared", 0))),
  };
}

function normalizeSwarmRibbon(
  raw: unknown,
  nodesForMix: readonly SwarmOrgTreeNode[] = [],
): SwarmCommandRibbon {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidSwarmFabricResponseError("Invalid swarm fabric response: expected an object.");
  }
  const existingMix = readObj(raw, "computeMix");
  const existingMerkle = readObj(raw, "merkleProof");
  const swarmId = readStr(raw, "id") || readStr(raw, "swarmId");
  if (swarmId.length === 0) {
    throw new InvalidSwarmFabricResponseError("Invalid swarm fabric response: missing swarm id.");
  }
  const title = readStr(raw, "title") || swarmId;
  const counts = readObj(raw, "statusCounts");
  const budget = readObj(raw, "budget");
  const totalAgents = Math.max(
    0,
    Math.floor(
      readNum(
        raw,
        "totalLogicalAgents",
        readNum(raw, "totalAgents", counts !== undefined ? readNum(counts, "total", 0) : 0),
      ),
    ),
  );
  const activeAgents = Math.max(
    0,
    Math.floor(
      counts !== undefined
        ? readNum(counts, "working", 0) +
            readNum(counts, "spawning", 0) +
            readNum(counts, "verifying", 0)
        : readNum(raw, "activeAgents", 0),
    ),
  );
  const doneAgents = Math.max(
    0,
    Math.floor(
      counts !== undefined ? readNum(counts, "completed", 0) : readNum(raw, "doneAgents", 0),
    ),
  );
  const failedAgents = Math.max(
    0,
    Math.floor(
      counts !== undefined
        ? readNum(counts, "failed", 0) + readNum(counts, "halted", 0)
        : readNum(raw, "failedAgents", 0),
    ),
  );
  const spendMicroUsd = sanitizeMicroUsdString(
    budget !== undefined ? ownField(budget, "spentMicroUsd") : ownField(raw, "spendMicroUsd"),
  );
  const budgetCapMicroUsd = sanitizeMicroUsdString(
    budget !== undefined ? ownField(budget, "capMicroUsd") : ownField(raw, "budgetCapMicroUsd"),
  );
  const merkleRootHash = readStr(raw, "merkleRootHash");
  const proofPackCount = Math.max(0, Math.floor(readNum(raw, "proofPackCount", 0)));
  const updatedAt = readStr(raw, "updatedAt") || undefined;
  const rawState = ownField(raw, "status") ?? ownField(raw, "state");
  const inferredState: SwarmCommandRibbon["state"] =
    rawState !== undefined
      ? normalizeSwarmLifecycleState(rawState)
      : activeAgents > 0
        ? "running"
        : doneAgents > 0 || failedAgents > 0
          ? "completed"
          : "idle";
  const explicitProofPct = readOptNum(raw, "proofPassPct");
  const settled = doneAgents + failedAgents;
  const derivedProofPct =
    explicitProofPct !== undefined
      ? clampPct(explicitProofPct)
      : settled > 0
        ? clampPct(Math.round((doneAgents / settled) * 1000) / 10)
        : 0;
  const computeMix =
    existingMix !== undefined
      ? normalizeComputeMix(existingMix)
      : deriveComputeMixFromNodes(nodesForMix, totalAgents);
  const merkleProof =
    existingMerkle !== undefined
      ? normalizeMerkleBadge(existingMerkle)
      : merkleRootHash.length > 0
        ? normalizeMerkleBadge({
            rootHash: merkleRootHash,
            shortRoot: merkleRootHash.slice(0, 12),
            leafCount: proofPackCount,
            verifiedCount: 0,
            verified: false,
          })
        : normalizeMerkleBadge(undefined);
  return {
    swarmId,
    title,
    state: inferredState,
    totalAgents,
    activeAgents,
    doneAgents,
    failedAgents,
    computeMix,
    spendMicroUsd,
    budgetCapMicroUsd,
    proofPassPct: derivedProofPct,
    activeLeases: Math.max(
      0,
      Math.floor(readNum(raw, "activeLeaseCount", readNum(raw, "activeLeases", 0))),
    ),
    leaseConflicts: Math.max(0, Math.floor(readNum(raw, "leaseConflicts", 0))),
    merkleProof,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function normalizeSwarmTreeNode(raw: object): SwarmOrgTreeNode {
  const id = readStr(raw, "id", "node");
  const parentRaw = ownField(raw, "parentId");
  const parentId = typeof parentRaw === "string" ? cleanRemoteText(parentRaw) : null;
  const depth = clampDepth(readNum(raw, "depth", parentId === null ? 0 : 1));
  const label = readStr(raw, "label") || readStr(raw, "name") || id;
  const rawTier = ownField(raw, "tier");
  const tier: SwarmOrgTreeNode["tier"] =
    rawTier === "root" ||
    rawTier === "department" ||
    rawTier === "squad" ||
    rawTier === "role" ||
    rawTier === "worker"
      ? rawTier
      : normalizeSwarmTier(ownField(raw, "role"), depth);
  const budget = readObj(raw, "budget");
  const placement = readObj(raw, "placement");
  const rawArch = placement !== undefined ? readStr(placement, "arch") : readStr(raw, "arch");
  const arch = rawArch === "amd64" ? "x64" : rawArch || undefined;
  const computePool =
    readStr(raw, "computePool") ||
    (placement !== undefined ? readStr(placement, "runtime") : "") ||
    undefined;
  const rawSpend =
    budget !== undefined ? ownField(budget, "spentMicroUsd") : ownField(raw, "spendMicroUsd");
  const spendMicroUsd = rawSpend !== undefined ? sanitizeMicroUsdString(rawSpend) : undefined;
  const modelTier = readStr(raw, "modelTier") || readStr(raw, "model") || undefined;
  const childCount = Math.max(0, Math.floor(readNum(raw, "childCount", 0)));
  const explicitAgentCount = readOptNum(raw, "agentCount");
  const agentCount =
    explicitAgentCount !== undefined
      ? Math.max(0, Math.floor(explicitAgentCount))
      : Math.max(1, Math.floor(readNum(raw, "descendantCount", 0)) + 1);
  const activeCount = Math.max(
    0,
    Math.floor(readNum(raw, "activeCount", readNum(raw, "activeDescendants", 0))),
  );
  const doneCount = Math.max(
    0,
    Math.floor(readNum(raw, "doneCount", readNum(raw, "completedDescendants", 0))),
  );
  const failedCount = Math.max(
    0,
    Math.floor(readNum(raw, "failedCount", readNum(raw, "failedDescendants", 0))),
  );
  const rawExpanded = ownField(raw, "expanded");
  const expanded = typeof rawExpanded === "boolean" ? rawExpanded : depth < 2;
  const rawProof = readOptNum(raw, "proofPassPct");
  return {
    id,
    parentId,
    label,
    tier,
    depth,
    state: normalizeSwarmNodeState(ownField(raw, "state") ?? ownField(raw, "status")),
    agentCount,
    activeCount,
    doneCount,
    failedCount,
    childCount,
    expanded,
    ...(modelTier !== undefined ? { modelTier } : {}),
    ...(computePool !== undefined ? { computePool } : {}),
    ...(arch !== undefined ? { arch } : {}),
    ...(spendMicroUsd !== undefined ? { spendMicroUsd } : {}),
    ...(rawProof !== undefined ? { proofPassPct: clampPct(rawProof) } : {}),
  };
}

function normalizeSwarmWorkerRow(raw: object): SwarmWorkerRow {
  const id = readStr(raw, "id", "worker");
  const arch = readStr(raw, "arch", "x64");
  const rawProv = ownField(raw, "provider");
  const provider: SwarmComputeProvider =
    rawProv === "mac-arm64" ||
    rawProv === "linux-arm64" ||
    rawProv === "linux-x64" ||
    rawProv === "e2b" ||
    rawProv === "daytona" ||
    rawProv === "cloud" ||
    rawProv === "shared"
      ? rawProv
      : normalizeSwarmProvider(rawProv, undefined, arch);
  const currentTask = readStr(raw, "currentTask") || undefined;
  const lastTool = readStr(raw, "lastTool") || undefined;
  const rawSpend = ownField(raw, "spendMicroUsd");
  const spendMicroUsd = rawSpend !== undefined ? sanitizeMicroUsdString(rawSpend) : undefined;
  return {
    id,
    label: readStr(raw, "label") || id,
    squadId: readStr(raw, "squadId") || "root",
    state: normalizeSwarmNodeState(ownField(raw, "state") ?? ownField(raw, "status")),
    modelTier: readStr(raw, "modelTier") || "default",
    computeNode: readStr(raw, "computeNode") || "fabric",
    arch,
    provider,
    ...(currentTask !== undefined ? { currentTask } : {}),
    ...(lastTool !== undefined ? { lastTool } : {}),
    toolCount: Math.max(0, Math.floor(readNum(raw, "toolCount", 0))),
    ...(spendMicroUsd !== undefined ? { spendMicroUsd } : {}),
  };
}

function normalizeSwarmLeaseRow(raw: object): SwarmFileLeaseRow {
  const mode = ownField(raw, "mode") === "shared" ? "shared" : "exclusive";
  const expiresAt = readStr(raw, "expiresAt") || undefined;
  return {
    leaseId: readStr(raw, "leaseId", "lease"),
    holderId: readStr(raw, "holderId") || readStr(raw, "holderNodeId") || "unknown",
    pathPattern: readStr(raw, "pathPattern") || readStr(raw, "path") || "*",
    mode,
    conflictCount: Math.max(0, Math.floor(readNum(raw, "conflictCount", 0))),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function normalizeSwarmBoardMessage(raw: object): SwarmBoardMessage {
  const author =
    readStr(raw, "author") || readStr(raw, "authorName") || readStr(raw, "authorId") || "agent";
  const squadId = readStr(raw, "squadId") || readStr(raw, "scopeId") || "root";
  const rawMentions = ownField(raw, "mentions");
  const mentions = Array.isArray(rawMentions)
    ? rawMentions
        .filter((m): m is string => typeof m === "string")
        .map(cleanRemoteText)
        .filter((m) => m.length > 0)
    : [];
  const timestamp = readStr(raw, "timestamp") || readStr(raw, "createdAt") || "";
  const nodeHost = readStr(raw, "nodeHost") || undefined;
  const arch = readStr(raw, "arch") || undefined;
  const merkleLeafHash = readStr(raw, "merkleLeafHash") || undefined;
  return {
    seq: Math.max(0, Math.floor(readNum(raw, "seq", 0))),
    author,
    squadId,
    text: readStr(raw, "text", ""),
    mentions,
    badges: normalizeSwarmBadges(ownField(raw, "badges")),
    timestamp,
    ...(nodeHost !== undefined ? { nodeHost } : {}),
    ...(arch !== undefined ? { arch } : {}),
    ...(merkleLeafHash !== undefined ? { merkleLeafHash } : {}),
  };
}

function normalizeSwarmProjectionSnapshot(raw: unknown): SwarmProjectionSnapshot {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidSwarmFabricResponseError(
      "Invalid swarm fabric projection response: expected an object.",
    );
  }
  const proto = ownField(raw, "protocol");
  const rawRibbon = readObj(raw, "ribbon");
  if (proto === SWARM_PROJECTION_PROTOCOL && rawRibbon !== undefined) {
    const rawTree = readObj(raw, "tree");
    const rawTreeNodes = rawTree !== undefined ? ownField(rawTree, "nodes") : undefined;
    const nodes = Array.isArray(rawTreeNodes)
      ? rawTreeNodes
          .filter((n): n is object => n !== null && typeof n === "object" && !Array.isArray(n))
          .slice(0, MAX_TREE_NODES)
          .map(normalizeSwarmTreeNode)
      : [];
    const ribbon = normalizeSwarmRibbon(rawRibbon, nodes);
    const rawZoom = readNum(raw, "zoom", 1);
    const zoom: SwarmZoomLevel = rawZoom === 0 || rawZoom === 2 ? rawZoom : 1;
    const rawBoard = readObj(raw, "board");
    const rawMsgs = rawBoard !== undefined ? ownField(rawBoard, "messages") : undefined;
    const messages = Array.isArray(rawMsgs)
      ? rawMsgs
          .filter((m): m is object => m !== null && typeof m === "object" && !Array.isArray(m))
          .slice(-MAX_BOARD_MESSAGES)
          .map(normalizeSwarmBoardMessage)
      : [];
    const rawWorkers = rawBoard !== undefined ? ownField(rawBoard, "workers") : undefined;
    const workers = Array.isArray(rawWorkers)
      ? rawWorkers
          .filter((w): w is object => w !== null && typeof w === "object" && !Array.isArray(w))
          .slice(0, MAX_WORKERS)
          .map(normalizeSwarmWorkerRow)
      : [];
    const rawLeases = rawBoard !== undefined ? ownField(rawBoard, "leases") : undefined;
    const leases = Array.isArray(rawLeases)
      ? rawLeases
          .filter((l): l is object => l !== null && typeof l === "object" && !Array.isArray(l))
          .slice(0, MAX_LEASES)
          .map(normalizeSwarmLeaseRow)
      : [];
    const rawCompute = ownField(raw, "computeNodes");
    const computeNodes: SwarmComputeNodeRow[] = [];
    if (Array.isArray(rawCompute)) {
      for (const item of rawCompute) {
        const norm = normalizeSwarmComputeNode(item);
        if (norm !== undefined) computeNodes.push(norm);
      }
    }
    const parentRaw = rawTree !== undefined ? ownField(rawTree, "parentId") : null;
    const parentId = typeof parentRaw === "string" ? cleanRemoteText(parentRaw) : null;
    return {
      protocol: SWARM_PROJECTION_PROTOCOL,
      zoom,
      ribbon,
      tree: {
        nodes,
        totalNodeCount: Math.max(
          nodes.length,
          Math.floor(rawTree !== undefined ? readNum(rawTree, "totalNodeCount", nodes.length) : 0),
        ),
        visibleCap: Math.max(
          1,
          Math.floor(rawTree !== undefined ? readNum(rawTree, "visibleCap", 50) : 50),
        ),
        truncated: rawTree !== undefined && ownField(rawTree, "truncated") === true,
        parentId,
      },
      board: {
        squadId:
          (rawBoard !== undefined ? readStr(rawBoard, "squadId") : "") || ribbon.swarmId,
        squadLabel:
          (rawBoard !== undefined ? readStr(rawBoard, "squadLabel") : "") || ribbon.title,
        messages,
        workers,
        leases,
        totalMessages: Math.max(
          messages.length,
          Math.floor(rawBoard !== undefined ? readNum(rawBoard, "totalMessages", 0) : 0),
        ),
        lastSeq: Math.max(
          messages.reduce((acc, m) => Math.max(acc, m.seq), 0),
          Math.floor(rawBoard !== undefined ? readNum(rawBoard, "lastSeq", 0) : 0),
        ),
      },
      computeNodes,
      cursor: Math.max(0, Math.floor(readNum(raw, "cursor", 0))),
    };
  }
  const rawZoom = readNum(raw, "zoom", 1);
  const zoom: SwarmZoomLevel = rawZoom === 0 || rawZoom === 2 ? rawZoom : 1;
  const rawNodes = ownField(raw, "nodes");
  const nodes = Array.isArray(rawNodes)
    ? rawNodes
        .filter((n): n is object => n !== null && typeof n === "object" && !Array.isArray(n))
        .slice(0, MAX_TREE_NODES)
        .map(normalizeSwarmTreeNode)
    : [];
  const ribbon = normalizeSwarmRibbon(raw, nodes);
  const pageObj = readObj(raw, "page");
  const totalNodeCount = Math.max(
    nodes.length,
    Math.floor(
      readNum(
        raw,
        "totalLogicalAgents",
        pageObj !== undefined ? readNum(pageObj, "totalMatching", nodes.length) : nodes.length,
      ),
    ),
  );
  const visibleCap = Math.max(
    1,
    Math.floor(pageObj !== undefined ? readNum(pageObj, "limit", 50) : 50),
  );
  const truncated =
    pageObj !== undefined
      ? ownField(pageObj, "hasMore") === true || totalNodeCount > nodes.length
      : totalNodeCount > nodes.length;
  const parentRaw = ownField(raw, "parentId");
  const parentId = typeof parentRaw === "string" ? cleanRemoteText(parentRaw) : null;
  const workers: SwarmWorkerRow[] = nodes
    .filter((n) => n.tier === "worker" || n.depth >= 2)
    .slice(0, 32)
    .map((n) => ({
      id: n.id,
      label: n.label,
      squadId: n.parentId ?? ribbon.swarmId,
      state: n.state,
      modelTier: n.modelTier ?? "default",
      computeNode: n.computePool ?? "fabric",
      arch: n.arch ?? "x64",
      provider: normalizeSwarmProvider(n.computePool, undefined, n.arch),
      toolCount: 0,
      ...(n.spendMicroUsd !== undefined ? { spendMicroUsd: n.spendMicroUsd } : {}),
    }));
  return {
    protocol: SWARM_PROJECTION_PROTOCOL,
    zoom,
    ribbon,
    tree: {
      nodes,
      totalNodeCount,
      visibleCap,
      truncated,
      parentId,
    },
    board: {
      squadId: ribbon.swarmId,
      squadLabel: ribbon.title,
      messages: [],
      workers,
      leases: [],
      totalMessages: 0,
      lastSeq: 0,
    },
    computeNodes: [],
    cursor: 0,
  };
}

function normalizeSwarmComputeNode(raw: unknown): SwarmComputeNodeRow | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const nodeId = readStr(raw, "nodeId") || readStr(raw, "id");
  if (nodeId.length === 0) return undefined;
  const rawStatus = ownField(raw, "status") ?? ownField(raw, "health");
  const health: SwarmComputeNodeRow["health"] =
    rawStatus === "draining" || rawStatus === "offline" ? rawStatus : "online";
  const rawArch = readStr(raw, "arch", "x64");
  const arch = rawArch === "amd64" ? "x64" : rawArch;
  const rawProv = ownField(raw, "provider");
  const provider: SwarmComputeProvider =
    rawProv === "mac-arm64" ||
    rawProv === "linux-arm64" ||
    rawProv === "linux-x64" ||
    rawProv === "e2b" ||
    rawProv === "daytona" ||
    rawProv === "cloud" ||
    rawProv === "shared"
      ? rawProv
      : normalizeSwarmProvider(ownField(raw, "runtime"), ownField(raw, "os"), rawArch);
  const memoryMb = readNum(raw, "memoryMb", 0);
  const ramGb =
    readNum(raw, "ramGb", 0) > 0
      ? readNum(raw, "ramGb", 0)
      : memoryMb > 0
        ? Math.round(memoryMb / 1024)
        : undefined;
  const cpuCores = readNum(raw, "cpuCores", 0) > 0 ? readNum(raw, "cpuCores", 0) : undefined;
  const zone = readStr(raw, "zone") || readStr(raw, "region") || undefined;
  return {
    nodeId,
    label: readStr(raw, "label") || readStr(raw, "name") || nodeId,
    arch,
    provider,
    health,
    activeAgents: Math.max(0, Math.floor(readNum(raw, "activeAgents", 0))),
    maxAgents: Math.max(1, Math.floor(readNum(raw, "maxAgents", 1))),
    ...(ramGb !== undefined ? { ramGb } : {}),
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(zone !== undefined ? { zone } : {}),
  };
}

function normalizeSwarmOrgBlueprint(raw: unknown): SwarmOrgBlueprint | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const blueprintId = readStr(raw, "blueprintId") || readStr(raw, "id");
  if (blueprintId.length === 0) return undefined;
  const rawDepts = ownField(raw, "departments");
  const departments = Array.isArray(rawDepts)
    ? rawDepts
        .map((d) => {
          if (typeof d === "string") return cleanRemoteText(d);
          if (d !== null && typeof d === "object" && !Array.isArray(d)) {
            return readStr(d, "name") || readStr(d, "id");
          }
          return "";
        })
        .filter((s) => s.length > 0)
    : [];
  const defaultAgents = Math.max(
    1,
    Math.floor(readNum(raw, "defaultAgents", readNum(raw, "targetAgentCount", 1))),
  );
  const rawMode = ownField(raw, "verificationMode");
  const verificationMode: SwarmOrgBlueprint["verificationMode"] =
    rawMode === "merkle-strict" || rawMode === "tribunal" || rawMode === "standard"
      ? rawMode
      : ownField(raw, "blindVerificationRequired") === false
        ? "standard"
        : "merkle-strict";
  return {
    blueprintId,
    title: readStr(raw, "title") || readStr(raw, "name") || blueprintId,
    summary: readStr(raw, "summary") || readStr(raw, "description") || "",
    defaultAgents,
    maxAgents: Math.max(defaultAgents, Math.floor(readNum(raw, "maxAgents", defaultAgents))),
    departments,
    recommendedPool: readStr(raw, "recommendedPool") || "heterogeneous-mesh",
    verificationMode,
  };
}

function parseNamedSseFrame(
  eventName: string | undefined,
  candidate: object,
): SwarmProjectionStreamEvent | undefined {
  if (eventName === "projection") {
    const snap = normalizeSwarmProjectionSnapshot(candidate);
    return { type: "snapshot", cursor: snap.cursor, snapshot: snap };
  }
  if (eventName === "board") {
    const wrapped = readObj(candidate, "message") ?? candidate;
    const msg = normalizeSwarmBoardMessage(wrapped);
    return { type: "board.message", cursor: msg.seq, message: msg };
  }
  if (eventName === "node.update") {
    const node = normalizeSwarmTreeNode(candidate);
    const cursor = Math.max(
      0,
      Math.floor(readNum(candidate, "checkpointSeq", readNum(candidate, "cursor", 0))),
    );
    return { type: "tree.upsert", cursor, node };
  }
  if (eventName === "mcp.activity") {
    const seq = Math.max(0, Math.floor(readNum(candidate, "seq", 0)));
    const tool = readStr(candidate, "tool") || readStr(candidate, "method") || "mcp";
    const summary = readStr(candidate, "summary") || readStr(candidate, "text") || tool;
    const msg: SwarmBoardMessage = {
      seq,
      author: readStr(candidate, "client") || "mcp",
      squadId: readStr(candidate, "swarmId") || "mcp",
      text: `[mcp:${tool}] ${summary}`,
      mentions: [],
      badges: [],
      timestamp: readStr(candidate, "timestamp") || readStr(candidate, "createdAt") || "",
    };
    return { type: "board.message", cursor: seq, message: msg };
  }
  if (eventName === "halt") {
    const cursor = Math.max(
      0,
      Math.floor(readNum(candidate, "cursor", readNum(candidate, "seq", 0))),
    );
    const updatedAt = readStr(candidate, "updatedAt");
    return {
      type: "ribbon.delta",
      cursor,
      ribbon: {
        state: "halted",
        activeAgents: 0,
        ...(updatedAt.length > 0 ? { updatedAt } : {}),
      },
    };
  }
  const evtType = ownField(candidate, "type");
  if (evtType === "snapshot") {
    const snapObj = readObj(candidate, "snapshot");
    if (snapObj === undefined) return undefined;
    const snapshot = normalizeSwarmProjectionSnapshot(snapObj);
    return {
      type: "snapshot",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      snapshot,
    };
  }
  if (evtType === "ribbon.delta") {
    const deltaObj = readObj(candidate, "ribbon");
    if (deltaObj === undefined) return undefined;
    const delta: SwarmRibbonDelta = {
      ...(readStr(deltaObj, "title").length > 0 ? { title: readStr(deltaObj, "title") } : {}),
      ...(ownField(deltaObj, "state") !== undefined
        ? { state: normalizeSwarmLifecycleState(ownField(deltaObj, "state")) }
        : {}),
      ...(readOptNum(deltaObj, "totalAgents") !== undefined
        ? { totalAgents: Math.max(0, Math.floor(readNum(deltaObj, "totalAgents", 0))) }
        : {}),
      ...(readOptNum(deltaObj, "activeAgents") !== undefined
        ? { activeAgents: Math.max(0, Math.floor(readNum(deltaObj, "activeAgents", 0))) }
        : {}),
      ...(readOptNum(deltaObj, "doneAgents") !== undefined
        ? { doneAgents: Math.max(0, Math.floor(readNum(deltaObj, "doneAgents", 0))) }
        : {}),
      ...(readOptNum(deltaObj, "failedAgents") !== undefined
        ? { failedAgents: Math.max(0, Math.floor(readNum(deltaObj, "failedAgents", 0))) }
        : {}),
      ...(readObj(deltaObj, "computeMix") !== undefined
        ? { computeMix: normalizeComputeMix(readObj(deltaObj, "computeMix")!) }
        : {}),
      ...(ownField(deltaObj, "spendMicroUsd") !== undefined
        ? { spendMicroUsd: sanitizeMicroUsdString(ownField(deltaObj, "spendMicroUsd")) }
        : {}),
      ...(ownField(deltaObj, "budgetCapMicroUsd") !== undefined
        ? { budgetCapMicroUsd: sanitizeMicroUsdString(ownField(deltaObj, "budgetCapMicroUsd")) }
        : {}),
      ...(readOptNum(deltaObj, "proofPassPct") !== undefined
        ? { proofPassPct: clampPct(readNum(deltaObj, "proofPassPct", 0)) }
        : {}),
      ...(readOptNum(deltaObj, "activeLeases") !== undefined
        ? { activeLeases: Math.max(0, Math.floor(readNum(deltaObj, "activeLeases", 0))) }
        : {}),
      ...(readOptNum(deltaObj, "leaseConflicts") !== undefined
        ? { leaseConflicts: Math.max(0, Math.floor(readNum(deltaObj, "leaseConflicts", 0))) }
        : {}),
      ...(readObj(deltaObj, "merkleProof") !== undefined
        ? { merkleProof: normalizeMerkleBadge(readObj(deltaObj, "merkleProof")) }
        : {}),
      ...(readStr(deltaObj, "updatedAt").length > 0
        ? { updatedAt: readStr(deltaObj, "updatedAt") }
        : {}),
    };
    return {
      type: "ribbon.delta",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      ribbon: delta,
    };
  }
  if (evtType === "tree.upsert") {
    const nodeObj = readObj(candidate, "node");
    if (nodeObj === undefined) return undefined;
    return {
      type: "tree.upsert",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      node: normalizeSwarmTreeNode(nodeObj),
    };
  }
  if (evtType === "board.message") {
    const msgObj = readObj(candidate, "message");
    if (msgObj === undefined) return undefined;
    return {
      type: "board.message",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      message: normalizeSwarmBoardMessage(msgObj),
    };
  }
  if (evtType === "worker.upsert") {
    const workerObj = readObj(candidate, "worker");
    if (workerObj === undefined) return undefined;
    return {
      type: "worker.upsert",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      worker: normalizeSwarmWorkerRow(workerObj),
    };
  }
  if (evtType === "lease.upsert") {
    const leaseObj = readObj(candidate, "lease");
    if (leaseObj === undefined) return undefined;
    return {
      type: "lease.upsert",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      lease: normalizeSwarmLeaseRow(leaseObj),
    };
  }
  if (evtType === "merkle.verified") {
    const proofObj = readObj(candidate, "merkleProof");
    if (proofObj === undefined) return undefined;
    return {
      type: "merkle.verified",
      cursor: Math.max(0, Math.floor(readNum(candidate, "cursor", 0))),
      merkleProof: normalizeMerkleBadge(proofObj),
    };
  }
  return undefined;
}

export function parseSwarmSseChunk(rawChunk: string): readonly SwarmProjectionStreamEvent[] {
  const parsed: SwarmProjectionStreamEvent[] = [];
  const parser = new FrameParser(
    (frame) => {
      const payload = frame.data.trim();
      if (payload.length === 0 || payload === "[DONE]") return;
      try {
        const candidate: unknown = JSON.parse(payload);
        if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
          const eventName = frame.event === "message" ? undefined : frame.event;
          const evt = parseNamedSseFrame(eventName, candidate);
          if (evt !== undefined) {
            parsed.push(evt);
          }
        }
      } catch {
        // Ignore malformed/partial SSE JSON payloads.
      }
    },
    () => undefined,
    () => new Error("Swarm fabric SSE event exceeds 1 MiB limit."),
  );
  parser.push(rawChunk);
  return parsed;
}

/** Generate copy-paste MCP client configs for the Omega Swarm MCP server (35 tools). */
export function buildSwarmMcpClientConfigs(
  options: { readonly command?: string; readonly fabricBaseUrl?: string } = {},
): readonly SwarmMcpClientConfig[] {
  const command = options.command ?? "omega-swarm";
  const baseUrl = options.fabricBaseUrl ?? "http://127.0.0.1:4319";
  const env: Readonly<Record<string, string>> = {
    OMEGA_SWARM_FABRIC_URL: baseUrl,
  };
  const sharedServer = {
    mcpServers: {
      "omega-swarm": {
        command,
        args: ["mcp", "--stdio"],
        env,
      },
    },
  };
  return [
    {
      client: "claude",
      displayName: "Claude Code",
      configPath: "~/.claude.json",
      toolCount: SWARM_MCP_TOOL_COUNT,
      config: sharedServer,
    },
    {
      client: "cursor",
      displayName: "Cursor",
      configPath: "~/.cursor/mcp.json",
      toolCount: SWARM_MCP_TOOL_COUNT,
      config: sharedServer,
    },
    {
      client: "codex",
      displayName: "Codex CLI",
      configPath: "~/.codex/config.toml",
      toolCount: SWARM_MCP_TOOL_COUNT,
      config: sharedServer,
    },
    {
      client: "antigravity",
      displayName: "Antigravity",
      configPath: "~/.gemini/antigravity/mcp_config.json",
      toolCount: SWARM_MCP_TOOL_COUNT,
      config: sharedServer,
    },
    {
      client: "windsurf",
      displayName: "Windsurf",
      configPath: "~/.codeium/windsurf/mcp_config.json",
      toolCount: SWARM_MCP_TOOL_COUNT,
      config: sharedServer,
    },
  ];
}

export interface SwarmFabricHttpClientOptions {
  readonly baseUrl: string;
  readonly bearerToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly requestTimeoutMs?: number;
}

function normalizeBaseUrl(raw: string): string {
  let clean = raw;
  while (clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function combineSignalWithTimeout(
  caller: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller !== undefined ? AbortSignal.any([caller, timeout]) : timeout;
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readBoundedJson(response: Response, label: string): Promise<unknown> {
  const rawText = await response.text();
  if (Buffer.byteLength(rawText, "utf8") > MAX_RESPONSE_BYTES) {
    throw new InvalidSwarmFabricResponseError(
      `Swarm fabric response for ${label} exceeds ${MAX_RESPONSE_BYTES} bytes.`,
    );
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new InvalidSwarmFabricResponseError(`Swarm fabric returned invalid JSON for ${label}.`);
  }
}

type SwarmsListResponse =
  { readonly swarms?: readonly SwarmCommandRibbon[] } | readonly SwarmCommandRibbon[];

type NodesListResponse =
  { readonly nodes?: readonly SwarmComputeNodeRow[] } | readonly SwarmComputeNodeRow[];

type OrgsListResponse =
  { readonly orgs?: readonly SwarmOrgBlueprint[] } | readonly SwarmOrgBlueprint[];

type McpConfigsResponse =
  { readonly configs?: readonly SwarmMcpClientConfig[] } | readonly SwarmMcpClientConfig[];

/**
 * Live HTTP + SSE client speaking `/workspace/swarms/fabric/*` (Console <-> TUI shared schema).
 */
export function createSwarmFabricHttpClient(
  options: SwarmFabricHttpClientOptions,
): SwarmFabricClient {
  const base = normalizeBaseUrl(options.baseUrl);
  const fetchFn = sameHostFetch(options.fetchImpl ?? globalThis.fetch, {
    what: "Swarm fabric",
  });
  const authToken = ownField(options, "bearerToken");
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const makeHeaders = (
    accept: string,
    extra?: Readonly<Record<string, string>>,
  ): Record<string, string> => {
    const headers: Record<string, string> = {
      accept,
      "content-type": "application/json",
      ...extra,
    };
    if (typeof authToken === "string" && authToken.length > 0) {
      headers.authorization = `Bearer ${authToken}`;
    }
    return headers;
  };

  const requestJson = async (
    method: "GET" | "POST",
    pathSuffix: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (signal?.aborted) {
      throw new Error("Swarm fabric request cancelled.");
    }
    const fullUrl = `${base}${SWARM_FABRIC_BASE_PATH}${pathSuffix}`;
    const response = await fetchFn(fullUrl, {
      method,
      headers: makeHeaders("application/json"),
      signal: combineSignalWithTimeout(signal, timeoutMs),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      throw new Error(`Swarm fabric HTTP ${response.status} on ${method} ${pathSuffix}`);
    }
    return readBoundedJson(response, `${method} ${pathSuffix}`);
  };

  return {
    async listSwarms(opts) {
      const payload = (await requestJson("GET", "/swarms", undefined, opts?.signal)) as
        | SwarmsListResponse
        | unknown;
      const rawList = Array.isArray(payload)
        ? payload
        : payload !== null && typeof payload === "object"
          ? ownField(payload, "swarms")
          : undefined;
      if (!Array.isArray(rawList)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /swarms response: expected an array.",
        );
      }
      return rawList.map((item) => normalizeSwarmRibbon(item));
    },

    async fetchTree(swarmId, opts) {
      const params = new URLSearchParams();
      if (opts?.zoom !== undefined) params.set("zoom", String(opts.zoom));
      if (opts?.parentId !== undefined) params.set("parentId", opts.parentId);
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      const qs = params.toString();
      const raw = await requestJson(
        "GET",
        `/swarms/${pathSegment(swarmId)}/tree${qs.length > 0 ? `?${qs}` : ""}`,
        undefined,
        opts?.signal,
      );
      return normalizeSwarmProjectionSnapshot(raw);
    },

    async fetchBoard(swarmId, opts) {
      const params = new URLSearchParams();
      if (opts?.since !== undefined) params.set("since", String(opts.since));
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      const qs = params.toString();
      const raw = await requestJson(
        "GET",
        `/swarms/${pathSegment(swarmId)}/board${qs.length > 0 ? `?${qs}` : ""}`,
        undefined,
        opts?.signal,
      );
      const rawList = Array.isArray(raw)
        ? raw
        : raw !== null && typeof raw === "object"
          ? ownField(raw, "messages")
          : undefined;
      if (!Array.isArray(rawList)) return [];
      return rawList
        .filter((m): m is object => m !== null && typeof m === "object" && !Array.isArray(m))
        .slice(-MAX_BOARD_MESSAGES)
        .map(normalizeSwarmBoardMessage);
    },

    async scaleSwarm(swarmId, targetAgents, opts) {
      const optPool = opts !== undefined ? ownField(opts, "pool") : undefined;
      const optDryRun = opts !== undefined ? ownField(opts, "dryRun") : undefined;
      const raw = await requestJson(
        "POST",
        `/swarms/${pathSegment(swarmId)}/scale`,
        {
          targetAgents,
          targetAgentCount: targetAgents,
          ...(optPool !== undefined ? { pool: optPool } : {}),
          ...(optDryRun !== undefined ? { dryRun: optDryRun } : {}),
        },
        opts?.signal,
      );
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /scale response: expected an object.",
        );
      }
      if (typeof ownField(raw, "applied") === "boolean") {
        const mixObj = readObj(raw, "computeMix");
        return {
          swarmId: readStr(raw, "swarmId") || swarmId,
          previousAgents: Math.max(0, Math.floor(readNum(raw, "previousAgents", 0))),
          targetAgents: Math.max(0, Math.floor(readNum(raw, "targetAgents", targetAgents))),
          computeMix:
            mixObj !== undefined
              ? normalizeComputeMix(mixObj)
              : { arm64: 0, cloud: 0, e2b: 0, shared: targetAgents },
          estimatedBurnMicroUsdPerMin: sanitizeMicroUsdString(
            ownField(raw, "estimatedBurnMicroUsdPerMin"),
          ),
          applied: ownField(raw, "applied") === true,
          mode: ownField(raw, "mode") === "plan" ? "plan" : "live",
        };
      }
      const wrappedSwarm = readObj(raw, "swarm");
      if (wrappedSwarm === undefined) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /scale response: missing confirmation.",
        );
      }
      const ribbon = normalizeSwarmRibbon(wrappedSwarm);
      return {
        swarmId: ribbon.swarmId,
        previousAgents: 0,
        targetAgents: ribbon.totalAgents > 0 ? ribbon.totalAgents : targetAgents,
        computeMix: ribbon.computeMix,
        estimatedBurnMicroUsdPerMin: "0",
        applied: optDryRun !== true && ribbon.totalAgents === targetAgents,
        mode: "live",
      };
    },

    async listNodes(opts) {
      const payload = (await requestJson("GET", "/nodes", undefined, opts?.signal)) as
        | NodesListResponse
        | unknown;
      const rawList = Array.isArray(payload)
        ? payload
        : payload !== null && typeof payload === "object"
          ? ownField(payload, "nodes")
          : undefined;
      if (!Array.isArray(rawList)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /nodes response: expected an array.",
        );
      }
      const out: SwarmComputeNodeRow[] = [];
      for (const item of rawList) {
        const normalized = normalizeSwarmComputeNode(item);
        if (normalized !== undefined) out.push(normalized);
      }
      return out;
    },

    async listOrgs(opts) {
      const payload = (await requestJson("GET", "/orgs", undefined, opts?.signal)) as
        | OrgsListResponse
        | unknown;
      const rawList = Array.isArray(payload)
        ? payload
        : payload !== null && typeof payload === "object"
          ? ownField(payload, "orgs")
          : undefined;
      if (!Array.isArray(rawList)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /orgs response: expected an array.",
        );
      }
      const out: SwarmOrgBlueprint[] = [];
      for (const item of rawList) {
        const normalized = normalizeSwarmOrgBlueprint(item);
        if (normalized !== undefined) out.push(normalized);
      }
      return out;
    },

    async launchOrg(blueprintId, opts) {
      const raw = await requestJson(
        "POST",
        `/orgs/${pathSegment(blueprintId)}/launch`,
        opts?.targetAgents !== undefined
          ? { targetAgents: opts.targetAgents, targetAgentCount: opts.targetAgents }
          : {},
        opts?.signal,
      );
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /orgs/launch response: expected an object.",
        );
      }
      const wrapped = readObj(raw, "swarm");
      return normalizeSwarmRibbon(wrapped ?? raw);
    },

    async fetchMerkleProof(swarmId, opts) {
      const raw = await requestJson(
        "GET",
        `/swarms/${pathSegment(swarmId)}/merkle-proof`,
        undefined,
        opts?.signal,
      );
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /merkle-proof response: expected an object.",
        );
      }
      return normalizeMerkleBadge(raw);
    },

    async fetchMcpConfigs(opts) {
      const payload = (await requestJson("GET", "/mcp/configs", undefined, opts?.signal)) as
        | McpConfigsResponse
        | unknown;
      const rawList = Array.isArray(payload)
        ? payload
        : payload !== null && typeof payload === "object"
          ? ownField(payload, "configs")
          : undefined;
      if (!Array.isArray(rawList)) return [];
      return rawList as readonly SwarmMcpClientConfig[];
    },

    async forkSwarm(swarmId, fromSeq, opts) {
      const raw = await requestJson(
        "POST",
        "/fork",
        {
          swarmId,
          fromSeq,
          atSeq: fromSeq,
          ...(opts?.goal !== undefined ? { goal: opts.goal, objective: opts.goal } : {}),
        },
        opts?.signal,
      );
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /fork response: expected an object.",
        );
      }
      if (typeof ownField(raw, "applied") === "boolean") {
        return {
          parentSwarmId: readStr(raw, "parentSwarmId") || swarmId,
          forkedSwarmId: readStr(raw, "forkedSwarmId") || `${swarmId}-fork-${fromSeq}`,
          fromSeq: Math.max(0, Math.floor(readNum(raw, "fromSeq", fromSeq))),
          inheritedMessages: Math.max(0, Math.floor(readNum(raw, "inheritedMessages", 0))),
          merkleAnchor: readStr(raw, "merkleAnchor") || "—",
          goal: readStr(raw, "goal") || opts?.goal || "counterfactual branch",
          applied: ownField(raw, "applied") === true,
          mode: ownField(raw, "mode") === "plan" ? "plan" : "live",
        };
      }
      const forkedSwarmId = readStr(raw, "forkedSwarmId");
      if (forkedSwarmId.length === 0) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /fork response: missing forkedSwarmId.",
        );
      }
      const wrapped = readObj(raw, "swarm");
      const rawRoot = wrapped !== undefined ? readStr(wrapped, "merkleRootHash") : "";
      const merkleAnchor = rawRoot.length > 0 ? rawRoot.slice(0, 12) : "—";
      return {
        parentSwarmId: readStr(raw, "sourceSwarmId") || swarmId,
        forkedSwarmId,
        fromSeq: Math.max(0, Math.floor(readNum(raw, "forkSeq", fromSeq))),
        inheritedMessages: Math.max(0, Math.floor(readNum(raw, "reusedReceiptCount", 0))),
        merkleAnchor,
        goal: opts?.goal ?? "counterfactual branch",
        applied: true,
        mode: "live",
      };
    },

    async evolveSwarm(swarmId, opts) {
      const raw = await requestJson(
        "POST",
        "/evolve",
        {
          swarmId,
          ...(opts?.generations !== undefined ? { generations: opts.generations } : {}),
          ...(opts?.goal !== undefined ? { goal: opts.goal } : {}),
        },
        opts?.signal,
      );
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /evolve response: expected an object.",
        );
      }
      if (typeof ownField(raw, "applied") === "boolean") {
        const rawMuts = ownField(raw, "mutations");
        const mutations = Array.isArray(rawMuts)
          ? rawMuts.filter((m): m is string => typeof m === "string").map(cleanRemoteText)
          : [];
        return {
          swarmId: readStr(raw, "swarmId") || swarmId,
          generation: Math.max(1, Math.floor(readNum(raw, "generation", opts?.generations ?? 1))),
          goal: readStr(raw, "goal") || opts?.goal || "evolve org genome",
          mutations,
          projectedSpeedupPct: clampPct(readNum(raw, "projectedSpeedupPct", 0)),
          merkleRoot: readStr(raw, "merkleRoot") || "—",
          applied: ownField(raw, "applied") === true,
          mode: ownField(raw, "mode") === "plan" ? "plan" : "live",
        };
      }
      const rawMuts = ownField(raw, "mutations");
      const mutations = Array.isArray(rawMuts)
        ? rawMuts
            .map((m) => {
              if (typeof m === "string") return cleanRemoteText(m);
              if (m !== null && typeof m === "object" && !Array.isArray(m)) {
                const kind = readStr(m, "kind");
                const rationale = readStr(m, "rationale");
                return rationale.length > 0 ? `${kind}: ${rationale}` : kind;
              }
              return "";
            })
            .filter((s) => s.length > 0)
        : [];
      const rawRoot = readStr(raw, "merkleRootHash");
      return {
        swarmId: readStr(raw, "swarmId") || swarmId,
        generation: opts?.generations ?? 1,
        goal: opts?.goal ?? "evolve org genome",
        mutations,
        projectedSpeedupPct: mutations.length > 0 ? 15 : 0,
        merkleRoot: rawRoot.length > 0 ? rawRoot.slice(0, 12) : "—",
        applied: ownField(raw, "status") === "applied",
        mode: "live",
      };
    },

    async raceSwarm(swarmId, opts) {
      const raw = await requestJson(
        "POST",
        "/race",
        {
          swarmId,
          ...(opts?.candidates !== undefined ? { candidates: opts.candidates } : {}),
          ...(opts?.goal !== undefined ? { goal: opts.goal, objective: opts.goal } : {}),
        },
        opts?.signal,
      );
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /race response: expected an object.",
        );
      }
      const rawCands = ownField(raw, "candidates");
      const hasAppliedFlag = typeof ownField(raw, "applied") === "boolean";
      const winnerId = readStr(raw, "winnerCandidateId") || readStr(raw, "winnerId");
      if (!hasAppliedFlag && !Array.isArray(rawCands) && winnerId.length === 0) {
        throw new InvalidSwarmFabricResponseError(
          "Invalid swarm fabric /race response: missing race confirmation.",
        );
      }
      const rootHex = readStr(raw, "merkleRootHash");
      const fallbackShortRoot = rootHex.length > 0 ? rootHex.slice(0, 12) : "—";
      const candidates: SwarmRaceCandidate[] = Array.isArray(rawCands)
        ? rawCands
            .filter((c): c is object => c !== null && typeof c === "object" && !Array.isArray(c))
            .map((c) => {
              const candidateId = readStr(c, "candidateId") || "cand";
              return {
                candidateId,
                topology:
                  readStr(c, "topology") ||
                  readStr(c, "strategy") ||
                  readStr(c, "label") ||
                  "candidate",
                proofScore: clampPct(readNum(c, "proofScore", readNum(c, "verifierScore", 0))),
                spendMicroUsd: sanitizeMicroUsdString(
                  ownField(c, "spendMicroUsd") ?? ownField(c, "spentMicroUsd"),
                ),
                merkleShortRoot: readStr(c, "merkleShortRoot") || fallbackShortRoot,
                winner:
                  ownField(c, "winner") === true ||
                  (winnerId.length > 0 && candidateId === winnerId) ||
                  ownField(c, "status") === "winner",
              };
            })
        : [];
      const confirmedApplied = hasAppliedFlag
        ? ownField(raw, "applied") === true
        : ownField(raw, "evcTriggered") !== false &&
          (winnerId.length > 0 || candidates.length > 0);
      return {
        swarmId: readStr(raw, "swarmId") || swarmId,
        goal: readStr(raw, "goal") || readStr(raw, "objective") || opts?.goal || "speculative race",
        candidates,
        winnerId: winnerId || candidates.find((c) => c.winner)?.candidateId || "",
        applied: confirmedApplied,
        mode: ownField(raw, "mode") === "plan" ? "plan" : "live",
      };
    },

    async subscribeStream(swarmId, onEvent, opts) {
      const callerSignal = opts?.signal;
      const maxReconnects = opts?.maxReconnects ?? DEFAULT_STREAM_MAX_RECONNECTS;
      const reconnectDelayMs = opts?.reconnectDelayMs ?? DEFAULT_STREAM_RECONNECT_MS;
      const idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS;
      const params = new URLSearchParams();
      if (opts?.zoom !== undefined) params.set("zoom", String(opts.zoom));
      if (opts?.since !== undefined) params.set("since", String(opts.since));
      const qs = params.toString();
      const streamPath = `/swarms/${pathSegment(swarmId)}/stream${qs.length > 0 ? `?${qs}` : ""}`;
      const fullUrl = `${base}${SWARM_FABRIC_BASE_PATH}${streamPath}`;

      let lastEventId: string | undefined;
      let consecutiveEmptyDrops = 0;

      for (;;) {
        if (callerSignal?.aborted) return;
        const connController = new AbortController();
        const forwardAbort = (): void => {
          connController.abort();
        };
        callerSignal?.addEventListener("abort", forwardAbort, { once: true });
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let idledOut = false;
        const armIdle = (): void => {
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            idledOut = true;
            connController.abort();
          }, idleTimeoutMs);
        };
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let deliveredInConn = false;
        let sawCleanEof = false;

        try {
          armIdle();
          const response = await fetchFn(fullUrl, {
            method: "GET",
            headers: makeHeaders(
              "text/event-stream",
              lastEventId !== undefined ? { "last-event-id": lastEventId } : undefined,
            ),
            signal: connController.signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Swarm fabric stream HTTP ${response.status} on ${swarmId}`);
          }
          if (response.body === null) {
            return;
          }
          reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parser = new FrameParser(
            (frame) => {
              deliveredInConn = true;
              if (frame.id !== undefined) lastEventId = frame.id;
              const payload = frame.data.trim();
              if (payload.length === 0 || payload === "[DONE]") return;
              try {
                const candidate: unknown = JSON.parse(payload);
                if (
                  candidate !== null &&
                  typeof candidate === "object" &&
                  !Array.isArray(candidate)
                ) {
                  const eventName = frame.event === "message" ? undefined : frame.event;
                  const evt = parseNamedSseFrame(eventName, candidate);
                  if (evt !== undefined) {
                    onEvent(evt);
                  }
                }
              } catch {
                // Ignore malformed SSE JSON payloads.
              }
            },
            () => {
              deliveredInConn = true;
            },
            () => new Error("Swarm fabric SSE event exceeds 1 MiB limit."),
          );

          for (;;) {
            armIdle();
            const chunk = await reader.read();
            if (chunk.done) {
              const tail = decoder.decode();
              if (tail.length > 0) parser.push(tail);
              parser.push("\n\n");
              sawCleanEof = true;
              break;
            }
            parser.push(decoder.decode(chunk.value, { stream: true }));
          }
        } catch (err) {
          if (callerSignal?.aborted) return;
          if (!idledOut && consecutiveEmptyDrops >= maxReconnects) {
            throw err;
          }
          if (
            !idledOut &&
            err instanceof Error &&
            err.message.includes("Swarm fabric stream HTTP")
          ) {
            throw err;
          }
          if (!idledOut && err instanceof Error && err.message.includes("exceeds 1 MiB")) {
            throw err;
          }
        } finally {
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          callerSignal?.removeEventListener("abort", forwardAbort);
          connController.abort();
          void reader?.cancel().catch(() => undefined);
        }

        if (callerSignal?.aborted) return;
        if (sawCleanEof && deliveredInConn && maxReconnects === 0) return;
        if (sawCleanEof && maxReconnects <= 0) return;
        if (sawCleanEof && !idledOut && opts?.maxReconnects === undefined) {
          // Cleanly closed stream ends when caller did not opt into reconnects.
          return;
        }
        consecutiveEmptyDrops = deliveredInConn ? 1 : consecutiveEmptyDrops + 1;
        if (consecutiveEmptyDrops > maxReconnects) return;
        await delayWithSignal(reconnectDelayMs, callerSignal);
      }
    },
  };
}
