import { createHash } from "node:crypto";
import type {
  SocietyBoardMember,
  SocietyBoardStatus,
  SocietyBoardView,
} from "@omega/studio-protocol";
import { ownField } from "../../own-fields.js";
import { pathSegment } from "../../path-segment.js";
import { sameHostFetch } from "../../same-host-fetch.js";
import type { SocietyStatus, SocietyTree, SocietyTreeNode } from "../../society/contract.js";
import type { SocietyLaneTreeSummary } from "../society-lane-tree.js";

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
  readonly listSwarms: () => Promise<readonly SwarmCommandRibbon[]>;
  readonly fetchTree: (
    swarmId: string,
    options?: {
      readonly zoom?: SwarmZoomLevel;
      readonly parentId?: string;
      readonly limit?: number;
    },
  ) => Promise<SwarmProjectionSnapshot>;
  readonly scaleSwarm: (
    swarmId: string,
    targetAgents: number,
    options?: { readonly pool?: string; readonly dryRun?: boolean },
  ) => Promise<SwarmScaleResult>;
  readonly listNodes: () => Promise<readonly SwarmComputeNodeRow[]>;
  readonly listOrgs: () => Promise<readonly SwarmOrgBlueprint[]>;
  readonly launchOrg: (
    blueprintId: string,
    options?: { readonly targetAgents?: number },
  ) => Promise<SwarmCommandRibbon>;
  readonly fetchMerkleProof: (swarmId: string) => Promise<SwarmMerkleProofBadge>;
  readonly fetchMcpConfigs: () => Promise<readonly SwarmMcpClientConfig[]>;
  readonly forkSwarm: (
    swarmId: string,
    fromSeq: number,
    options?: { readonly goal?: string },
  ) => Promise<SwarmForkResult>;
  readonly evolveSwarm: (
    swarmId: string,
    options?: { readonly generations?: number; readonly goal?: string },
  ) => Promise<SwarmEvolveResult>;
  readonly raceSwarm: (
    swarmId: string,
    options?: { readonly candidates?: number; readonly goal?: string },
  ) => Promise<SwarmRaceResult>;
  readonly subscribeStream: (
    swarmId: string,
    onEvent: (evt: SwarmProjectionStreamEvent) => void,
    options?: { readonly signal?: AbortSignal },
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
    const thousands = safe / 1_000;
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
): { readonly rows: readonly SwarmOrgTreeNode[]; readonly hiddenCount: number } {
  const limit = Math.max(1, Math.floor(maxRows));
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
  const roots = childrenByParent.get(null) ?? [];
  const stack: SwarmOrgTreeNode[] = [...roots].reverse();

  while (stack.length > 0 && rows.length < limit) {
    const current = stack.pop();
    if (current === undefined) break;
    const isExpanded = expandedIds.has(current.id) || (expandedIds.size === 0 && current.expanded);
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
  const proofPassPct =
    totalAgents === 0
      ? 100
      : Math.max(
          0,
          Math.min(
            100,
            Math.round(
              (Math.max(1, totalAgents - failedAgents - unverifiedCount) / totalAgents) * 1000,
            ) / 10,
          ),
        );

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

/** Pure immutable SSE projection reducer. */
export function applySwarmProjectionEvent(
  current: SwarmProjectionSnapshot,
  evt: SwarmProjectionStreamEvent,
): SwarmProjectionSnapshot {
  if (evt.type === "snapshot") {
    return evt.snapshot;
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
      const nextNodes =
        idx >= 0
          ? [...current.tree.nodes.slice(0, idx), evt.node, ...current.tree.nodes.slice(idx + 1)]
          : [...current.tree.nodes, evt.node];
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
      const exists = current.board.messages.some((m) => m.seq === evt.message.seq);
      const nextMessages = exists
        ? current.board.messages.map((m) => (m.seq === evt.message.seq ? evt.message : m))
        : [...current.board.messages, evt.message].sort((a, b) => a.seq - b.seq);
      const lastSeq = Math.max(current.board.lastSeq, evt.message.seq);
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
      const nextWorkers =
        idx >= 0
          ? [...prevWorkers.slice(0, idx), evt.worker, ...prevWorkers.slice(idx + 1)]
          : [...prevWorkers, evt.worker];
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
      const nextLeases =
        idx >= 0
          ? [...prevLeases.slice(0, idx), evt.lease, ...prevLeases.slice(idx + 1)]
          : [...prevLeases, evt.lease];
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

function readStr(obj: object, key: string, fallback = ""): string {
  const v = ownField(obj, key);
  return typeof v === "string" ? v : fallback;
}

function readObj(obj: object, key: string): object | undefined {
  const v = ownField(obj, key);
  return v !== null && typeof v === "object" ? v : undefined;
}

function normalizeMerkleBadge(raw: unknown): SwarmMerkleProofBadge {
  if (raw !== null && typeof raw === "object") {
    const rootHash = readStr(raw, "rootHash") || computeMerkleRootHex(["empty"]);
    const shortRoot = readStr(raw, "shortRoot") || rootHash.slice(0, 12);
    const leafCount = readNum(raw, "leafCount", 0);
    const verifiedCount = readNum(raw, "verifiedCount", leafCount);
    const verified = ownField(raw, "verified") !== false;
    const lastVerifiedAt =
      readStr(raw, "lastVerifiedAt") || readStr(raw, "generatedAt") || undefined;
    return {
      rootHash,
      shortRoot,
      leafCount,
      verifiedCount,
      verified,
      algorithm: "sha256-merkle-v1",
      ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
    };
  }
  const emptyRoot = computeMerkleRootHex(["empty"]);
  return {
    rootHash: emptyRoot,
    shortRoot: emptyRoot.slice(0, 12),
    leafCount: 0,
    verifiedCount: 0,
    verified: true,
    algorithm: "sha256-merkle-v1",
  };
}

function normalizeSwarmRibbon(raw: unknown): SwarmCommandRibbon {
  if (raw === null || typeof raw !== "object") {
    return createHyperscaleRollupProjection({ totalAgents: 0 }).ribbon;
  }
  const existingMix = readObj(raw, "computeMix");
  const existingMerkle = readObj(raw, "merkleProof");
  if (typeof ownField(raw, "swarmId") === "string" && existingMix !== undefined) {
    return {
      ...(raw as SwarmCommandRibbon),
      merkleProof: normalizeMerkleBadge(existingMerkle),
    };
  }
  const swarmId = readStr(raw, "id") || readStr(raw, "swarmId") || "swarm-live";
  const title = readStr(raw, "title") || swarmId;
  const counts = readObj(raw, "statusCounts");
  const budget = readObj(raw, "budget");
  const totalAgents = readNum(
    raw,
    "totalLogicalAgents",
    readNum(raw, "totalAgents", counts !== undefined ? readNum(counts, "total", 0) : 0),
  );
  const activeAgents =
    counts !== undefined
      ? readNum(counts, "working", 0) +
        readNum(counts, "spawning", 0) +
        readNum(counts, "verifying", 0)
      : readNum(raw, "activeAgents", 0);
  const doneAgents =
    counts !== undefined ? readNum(counts, "completed", 0) : readNum(raw, "doneAgents", 0);
  const failedAgents =
    counts !== undefined
      ? readNum(counts, "failed", 0) + readNum(counts, "halted", 0)
      : readNum(raw, "failedAgents", 0);
  const spendMicroUsd =
    budget !== undefined
      ? readStr(budget, "spentMicroUsd", "0")
      : readStr(raw, "spendMicroUsd", "0");
  const budgetCapMicroUsd =
    budget !== undefined
      ? readStr(budget, "capMicroUsd", "0")
      : readStr(raw, "budgetCapMicroUsd", "0");
  const merkleRootHash = readStr(raw, "merkleRootHash") || computeMerkleRootHex([swarmId]);
  const proofPackCount = readNum(raw, "proofPackCount", 0);
  const updatedAt = readStr(raw, "updatedAt") || undefined;
  return {
    swarmId,
    title,
    state: normalizeSwarmLifecycleState(ownField(raw, "status") ?? ownField(raw, "state")),
    totalAgents,
    activeAgents,
    doneAgents,
    failedAgents,
    computeMix: { arm64: 0, cloud: totalAgents, e2b: 0, shared: 0 },
    spendMicroUsd,
    budgetCapMicroUsd,
    proofPassPct:
      proofPackCount > 0 || doneAgents > 0 ? 100 : readNum(raw, "proofPassPct", 100),
    activeLeases: readNum(raw, "activeLeaseCount", readNum(raw, "activeLeases", 0)),
    leaseConflicts: readNum(raw, "leaseConflicts", 0),
    merkleProof: normalizeMerkleBadge(
      existingMerkle ?? {
        rootHash: merkleRootHash,
        shortRoot: merkleRootHash.slice(0, 12),
        leafCount: proofPackCount,
        verifiedCount: proofPackCount,
        verified: true,
      },
    ),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function normalizeSwarmTreeNode(raw: object): SwarmOrgTreeNode {
  if (typeof ownField(raw, "label") === "string" && typeof ownField(raw, "tier") === "string") {
    return raw as SwarmOrgTreeNode;
  }
  const id = readStr(raw, "id", "node");
  const parentRaw = ownField(raw, "parentId");
  const parentId = typeof parentRaw === "string" ? parentRaw : null;
  const depth = readNum(raw, "depth", parentId === null ? 0 : 1);
  const budget = readObj(raw, "budget");
  const placement = readObj(raw, "placement");
  const rawArch = placement !== undefined ? readStr(placement, "arch") : readStr(raw, "arch");
  const arch = rawArch === "amd64" ? "x64" : rawArch || undefined;
  const computePool =
    placement !== undefined ? readStr(placement, "runtime") || undefined : undefined;
  const spendMicroUsd =
    budget !== undefined
      ? readStr(budget, "spentMicroUsd") || undefined
      : readStr(raw, "spendMicroUsd") || undefined;
  const modelTier = readStr(raw, "model") || readStr(raw, "modelTier") || undefined;
  const childCount = readNum(raw, "childCount", 0);
  const agentCount = Math.max(1, readNum(raw, "descendantCount", 0) + 1);
  const activeCount = readNum(raw, "activeDescendants", 0);
  const doneCount = readNum(raw, "completedDescendants", 0);
  const failedCount = readNum(raw, "failedDescendants", 0);
  return {
    id,
    parentId,
    label: readStr(raw, "name") || id,
    tier: normalizeSwarmTier(ownField(raw, "role"), depth),
    depth,
    state: normalizeSwarmNodeState(ownField(raw, "status") ?? ownField(raw, "state")),
    agentCount,
    activeCount,
    doneCount,
    failedCount,
    childCount,
    expanded: depth < 2,
    ...(modelTier !== undefined ? { modelTier } : {}),
    ...(computePool !== undefined ? { computePool } : {}),
    ...(arch !== undefined ? { arch } : {}),
    ...(spendMicroUsd !== undefined ? { spendMicroUsd } : {}),
  };
}

function normalizeSwarmBoardMessage(raw: object): SwarmBoardMessage {
  const author =
    readStr(raw, "author") || readStr(raw, "authorName") || readStr(raw, "authorId") || "agent";
  const squadId = readStr(raw, "squadId") || readStr(raw, "scopeId") || "root";
  const rawMentions = ownField(raw, "mentions");
  const mentions = Array.isArray(rawMentions)
    ? rawMentions.filter((m): m is string => typeof m === "string")
    : [];
  const timestamp = readStr(raw, "timestamp") || readStr(raw, "createdAt") || "";
  const nodeHost = readStr(raw, "nodeHost") || undefined;
  const arch = readStr(raw, "arch") || undefined;
  const merkleLeafHash = readStr(raw, "merkleLeafHash") || undefined;
  return {
    seq: readNum(raw, "seq", 0),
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
  if (raw !== null && typeof raw === "object") {
    const proto = ownField(raw, "protocol");
    if (proto === SWARM_PROJECTION_PROTOCOL && readObj(raw, "ribbon") !== undefined) {
      return raw as SwarmProjectionSnapshot;
    }
    const rawZoom = readNum(raw, "zoom", 1);
    const zoom: SwarmZoomLevel = rawZoom === 0 || rawZoom === 2 ? rawZoom : 1;
    const ribbon = normalizeSwarmRibbon(raw);
    const rawNodes = ownField(raw, "nodes");
    const nodes = Array.isArray(rawNodes)
      ? rawNodes
          .filter((n): n is object => n !== null && typeof n === "object")
          .map(normalizeSwarmTreeNode)
      : [];
    const pageObj = readObj(raw, "page");
    const totalNodeCount = readNum(
      raw,
      "totalLogicalAgents",
      pageObj !== undefined ? readNum(pageObj, "totalMatching", nodes.length) : nodes.length,
    );
    const visibleCap = pageObj !== undefined ? readNum(pageObj, "limit", 50) : 50;
    const truncated =
      pageObj !== undefined
        ? ownField(pageObj, "hasMore") === true || totalNodeCount > nodes.length
        : totalNodeCount > nodes.length;
    const parentRaw = ownField(raw, "parentId");
    const parentId = typeof parentRaw === "string" ? parentRaw : null;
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
  return createHyperscaleRollupProjection({ totalAgents: 0 });
}

function normalizeSwarmComputeNode(raw: unknown): SwarmComputeNodeRow | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const rawProvider = ownField(raw, "provider");
  const rawHealth = ownField(raw, "health");
  if (typeof rawProvider === "string" && typeof rawHealth === "string") {
    return raw as SwarmComputeNodeRow;
  }
  const nodeId = readStr(raw, "nodeId") || readStr(raw, "id");
  if (nodeId.length === 0) return undefined;
  const rawStatus = ownField(raw, "status") ?? ownField(raw, "health");
  const health: SwarmComputeNodeRow["health"] =
    rawStatus === "draining" || rawStatus === "offline" ? rawStatus : "online";
  const rawArch = readStr(raw, "arch", "x64");
  const arch = rawArch === "amd64" ? "x64" : rawArch;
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
    provider: normalizeSwarmProvider(ownField(raw, "runtime"), ownField(raw, "os"), rawArch),
    health,
    activeAgents: readNum(raw, "activeAgents", 0),
    maxAgents: readNum(raw, "maxAgents", 1),
    ...(ramGb !== undefined ? { ramGb } : {}),
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(zone !== undefined ? { zone } : {}),
  };
}

function normalizeSwarmOrgBlueprint(raw: unknown): SwarmOrgBlueprint | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  if (
    typeof ownField(raw, "blueprintId") === "string" &&
    typeof ownField(raw, "title") === "string"
  ) {
    return raw as SwarmOrgBlueprint;
  }
  const blueprintId = readStr(raw, "id") || readStr(raw, "blueprintId");
  if (blueprintId.length === 0) return undefined;
  const rawDepts = ownField(raw, "departments");
  const departments = Array.isArray(rawDepts)
    ? rawDepts
        .map((d) => {
          if (typeof d === "string") return d;
          if (d !== null && typeof d === "object") {
            return readStr(d, "name") || readStr(d, "id");
          }
          return "";
        })
        .filter((s) => s.length > 0)
    : [];
  const defaultAgents = readNum(raw, "targetAgentCount", readNum(raw, "defaultAgents", 1));
  return {
    blueprintId,
    title: readStr(raw, "name") || readStr(raw, "title") || blueprintId,
    summary: readStr(raw, "description") || readStr(raw, "summary") || "",
    defaultAgents,
    maxAgents: Math.max(defaultAgents, readNum(raw, "maxAgents", defaultAgents)),
    departments,
    recommendedPool: readStr(raw, "recommendedPool") || "heterogeneous-mesh",
    verificationMode:
      ownField(raw, "blindVerificationRequired") === false ? "standard" : "merkle-strict",
  };
}

function parseNamedSseFrame(
  eventName: string | undefined,
  candidate: object,
): SwarmProjectionStreamEvent | undefined {
  const evtType = ownField(candidate, "type");
  if (typeof evtType === "string") {
    return candidate as SwarmProjectionStreamEvent;
  }
  if (eventName === "projection") {
    const snap = normalizeSwarmProjectionSnapshot(candidate);
    return { type: "snapshot", cursor: snap.cursor, snapshot: snap };
  }
  if (eventName === "board") {
    const msg = normalizeSwarmBoardMessage(candidate);
    return { type: "board.message", cursor: msg.seq, message: msg };
  }
  if (eventName === "node.update") {
    const node = normalizeSwarmTreeNode(candidate);
    const cursor = readNum(candidate, "checkpointSeq", readNum(candidate, "cursor", 0));
    return { type: "tree.upsert", cursor, node };
  }
  if (eventName === "mcp.activity") {
    const seq = readNum(candidate, "seq", 0);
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
    const cursor = readNum(candidate, "cursor", readNum(candidate, "seq", 0));
    return {
      type: "ribbon.delta",
      cursor,
      ribbon: {
        state: "halted",
        activeAgents: 0,
        ...(readStr(candidate, "updatedAt").length > 0
          ? { updatedAt: readStr(candidate, "updatedAt") }
          : {}),
      },
    };
  }
  return undefined;
}

export function parseSwarmSseChunk(rawChunk: string): readonly SwarmProjectionStreamEvent[] {
  const parsed: SwarmProjectionStreamEvent[] = [];
  const frames = rawChunk.split(/\r?\n\r?\n/u);
  for (const frame of frames) {
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/u)) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (payload.length === 0 || payload === "[DONE]") continue;
    try {
      const candidate: unknown = JSON.parse(payload);
      if (candidate !== null && typeof candidate === "object") {
        const evt = parseNamedSseFrame(eventName, candidate);
        if (evt !== undefined) {
          parsed.push(evt);
        }
      }
    } catch {
      // Ignore malformed/partial SSE frames; caller buffers incomplete tail chunks.
    }
  }
  return parsed;
}

/** Generate copy-paste MCP client configs for the Omega Swarm MCP server (27+ tools). */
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
      configPath: "~/.codex/mcp.json",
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
}

function normalizeBaseUrl(raw: string): string {
  let clean = raw;
  while (clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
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

  const makeHeaders = (accept: string): Record<string, string> => {
    const headers: Record<string, string> = {
      accept,
      "content-type": "application/json",
    };
    if (typeof authToken === "string" && authToken.length > 0) {
      headers.authorization = `Bearer ${authToken}`;
    }
    return headers;
  };

  const requestJson = async <T>(
    method: "GET" | "POST",
    pathSuffix: string,
    body?: Record<string, unknown>,
  ): Promise<T> => {
    const fullUrl = `${base}${SWARM_FABRIC_BASE_PATH}${pathSuffix}`;
    const response = await fetchFn(fullUrl, {
      method,
      headers: makeHeaders("application/json"),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      throw new Error(`Swarm fabric HTTP ${response.status} on ${method} ${pathSuffix}`);
    }
    return (await response.json()) as T;
  };

  return {
    async listSwarms() {
      const payload = await requestJson<SwarmsListResponse>("GET", "/swarms");
      const rawList = Array.isArray(payload) ? payload : ownField(payload, "swarms");
      if (!Array.isArray(rawList)) return [];
      return rawList.map(normalizeSwarmRibbon);
    },

    async fetchTree(swarmId, opts) {
      const params = new URLSearchParams();
      if (opts?.zoom !== undefined) params.set("zoom", String(opts.zoom));
      if (opts?.parentId !== undefined) params.set("parentId", opts.parentId);
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      const qs = params.toString();
      const raw = await requestJson<unknown>(
        "GET",
        `/swarms/${pathSegment(swarmId)}/tree${qs.length > 0 ? `?${qs}` : ""}`,
      );
      return normalizeSwarmProjectionSnapshot(raw);
    },

    async scaleSwarm(swarmId, targetAgents, opts) {
      const optPool = opts !== undefined ? ownField(opts, "pool") : undefined;
      const optDryRun = opts !== undefined ? ownField(opts, "dryRun") : undefined;
      const raw = await requestJson<unknown>("POST", `/swarms/${pathSegment(swarmId)}/scale`, {
        targetAgents,
        targetAgentCount: targetAgents,
        ...(optPool !== undefined ? { pool: optPool } : {}),
        ...(optDryRun !== undefined ? { dryRun: optDryRun } : {}),
      });
      if (
        raw !== null &&
        typeof raw === "object" &&
        typeof ownField(raw, "applied") === "boolean"
      ) {
        return raw as SwarmScaleResult;
      }
      const wrappedSwarm =
        raw !== null && typeof raw === "object" ? readObj(raw, "swarm") : undefined;
      const ribbon = normalizeSwarmRibbon(wrappedSwarm ?? raw);
      return {
        swarmId: ribbon.swarmId,
        previousAgents: 0,
        targetAgents: ribbon.totalAgents > 0 ? ribbon.totalAgents : targetAgents,
        computeMix: ribbon.computeMix,
        estimatedBurnMicroUsdPerMin: "0",
        applied: optDryRun !== true,
        mode: "live",
      };
    },

    async listNodes() {
      const payload = await requestJson<NodesListResponse>("GET", "/nodes");
      const rawList = Array.isArray(payload) ? payload : ownField(payload, "nodes");
      if (!Array.isArray(rawList)) return [];
      const out: SwarmComputeNodeRow[] = [];
      for (const item of rawList) {
        const normalized = normalizeSwarmComputeNode(item);
        if (normalized !== undefined) out.push(normalized);
      }
      return out;
    },

    async listOrgs() {
      const payload = await requestJson<OrgsListResponse>("GET", "/orgs");
      const rawList = Array.isArray(payload) ? payload : ownField(payload, "orgs");
      if (!Array.isArray(rawList)) return [];
      const out: SwarmOrgBlueprint[] = [];
      for (const item of rawList) {
        const normalized = normalizeSwarmOrgBlueprint(item);
        if (normalized !== undefined) out.push(normalized);
      }
      return out;
    },

    async launchOrg(blueprintId, opts) {
      const raw = await requestJson<unknown>(
        "POST",
        `/orgs/${pathSegment(blueprintId)}/launch`,
        opts?.targetAgents !== undefined
          ? { targetAgents: opts.targetAgents, targetAgentCount: opts.targetAgents }
          : {},
      );
      const wrapped = raw !== null && typeof raw === "object" ? readObj(raw, "swarm") : undefined;
      return normalizeSwarmRibbon(wrapped ?? raw);
    },

    async fetchMerkleProof(swarmId) {
      const raw = await requestJson<unknown>(
        "GET",
        `/swarms/${pathSegment(swarmId)}/merkle-proof`,
      );
      return normalizeMerkleBadge(raw);
    },

    async fetchMcpConfigs() {
      const payload = await requestJson<McpConfigsResponse>("GET", "/mcp/configs");
      if (Array.isArray(payload)) return payload;
      const configs = ownField(payload, "configs");
      return Array.isArray(configs) ? (configs as readonly SwarmMcpClientConfig[]) : [];
    },

    async forkSwarm(swarmId, fromSeq, opts) {
      const raw = await requestJson<unknown>("POST", "/fork", {
        swarmId,
        fromSeq,
        atSeq: fromSeq,
        ...(opts?.goal !== undefined ? { goal: opts.goal, objective: opts.goal } : {}),
      });
      if (
        raw !== null &&
        typeof raw === "object" &&
        typeof ownField(raw, "applied") === "boolean"
      ) {
        return raw as SwarmForkResult;
      }
      if (raw !== null && typeof raw === "object") {
        const forkedSwarmId = readStr(raw, "forkedSwarmId") || `${swarmId}-fork-${fromSeq}`;
        const wrapped = readObj(raw, "swarm");
        const merkleAnchor =
          (wrapped !== undefined ? readStr(wrapped, "merkleRootHash") : "") ||
          computeMerkleRootHex([forkedSwarmId]).slice(0, 12);
        return {
          parentSwarmId: readStr(raw, "sourceSwarmId") || swarmId,
          forkedSwarmId,
          fromSeq: readNum(raw, "forkSeq", fromSeq),
          inheritedMessages: readNum(raw, "reusedReceiptCount", 0),
          merkleAnchor: merkleAnchor.slice(0, 12),
          goal: opts?.goal ?? "counterfactual branch",
          applied: true,
          mode: "live",
        };
      }
      return raw as SwarmForkResult;
    },

    async evolveSwarm(swarmId, opts) {
      const raw = await requestJson<unknown>("POST", "/evolve", {
        swarmId,
        ...(opts?.generations !== undefined ? { generations: opts.generations } : {}),
        ...(opts?.goal !== undefined ? { goal: opts.goal } : {}),
      });
      if (
        raw !== null &&
        typeof raw === "object" &&
        typeof ownField(raw, "applied") === "boolean"
      ) {
        return raw as SwarmEvolveResult;
      }
      if (raw !== null && typeof raw === "object") {
        const rawMuts = ownField(raw, "mutations");
        const mutations = Array.isArray(rawMuts)
          ? rawMuts
              .map((m) => {
                if (typeof m === "string") return m;
                if (m !== null && typeof m === "object") {
                  const kind = readStr(m, "kind");
                  const rationale = readStr(m, "rationale");
                  return rationale.length > 0 ? `${kind}: ${rationale}` : kind;
                }
                return "";
              })
              .filter((s) => s.length > 0)
          : [];
        return {
          swarmId: readStr(raw, "swarmId") || swarmId,
          generation: opts?.generations ?? 1,
          goal: opts?.goal ?? "evolve org genome",
          mutations,
          projectedSpeedupPct: mutations.length > 0 ? 15 : 0,
          merkleRoot: readStr(raw, "proposalId") || computeMerkleRootHex([swarmId]).slice(0, 12),
          applied: ownField(raw, "status") === "applied",
          mode: "live",
        };
      }
      return raw as SwarmEvolveResult;
    },

    async raceSwarm(swarmId, opts) {
      const raw = await requestJson<unknown>("POST", "/race", {
        swarmId,
        ...(opts?.candidates !== undefined ? { candidates: opts.candidates } : {}),
        ...(opts?.goal !== undefined ? { goal: opts.goal, objective: opts.goal } : {}),
      });
      if (
        raw !== null &&
        typeof raw === "object" &&
        typeof ownField(raw, "applied") === "boolean"
      ) {
        return raw as SwarmRaceResult;
      }
      if (raw !== null && typeof raw === "object") {
        const winnerId = readStr(raw, "winnerCandidateId") || readStr(raw, "winnerId") || "";
        const rootHex = readStr(raw, "merkleRootHash") || computeMerkleRootHex([swarmId]);
        const rawCands = ownField(raw, "candidates");
        const candidates: SwarmRaceCandidate[] = Array.isArray(rawCands)
          ? rawCands
              .filter((c): c is object => c !== null && typeof c === "object")
              .map((c) => {
                const candidateId = readStr(c, "candidateId") || "cand";
                return {
                  candidateId,
                  topology: readStr(c, "strategy") || readStr(c, "label") || "candidate",
                  proofScore: readNum(c, "verifierScore", 0),
                  spendMicroUsd: readStr(c, "spentMicroUsd", "0"),
                  merkleShortRoot: rootHex.slice(0, 12),
                  winner: candidateId === winnerId || ownField(c, "status") === "winner",
                };
              })
          : [];
        return {
          swarmId: readStr(raw, "swarmId") || swarmId,
          goal: readStr(raw, "objective") || opts?.goal || "speculative race",
          candidates,
          winnerId: winnerId || candidates.find((c) => c.winner)?.candidateId || "",
          applied: true,
          mode: "live",
        };
      }
      return raw as SwarmRaceResult;
    },

    async subscribeStream(swarmId, onEvent, opts) {
      const streamPath = `/swarms/${pathSegment(swarmId)}/stream`;
      const fullUrl = `${base}${SWARM_FABRIC_BASE_PATH}${streamPath}`;
      const response = await fetchFn(fullUrl, {
        method: "GET",
        headers: makeHeaders("text/event-stream"),
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      });
      if (!response.ok) {
        throw new Error(`Swarm fabric stream HTTP ${response.status} on ${swarmId}`);
      }
      if (response.body === null) {
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const boundary = buffer.lastIndexOf("\n\n");
        if (boundary >= 0) {
          const complete = buffer.slice(0, boundary + 2);
          buffer = buffer.slice(boundary + 2);
          for (const evt of parseSwarmSseChunk(complete)) {
            onEvent(evt);
          }
        }
      }
      if (buffer.trim().length > 0) {
        for (const evt of parseSwarmSseChunk(buffer)) {
          onEvent(evt);
        }
      }
    },
  };
}
