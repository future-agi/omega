/**
 * Core protocol constants and data contracts for `@omega/swarm`.
 */

/** Wire protocol identifier for `@omega/swarm` envelopes and projections. */
export const OMEGA_SWARM_PROTOCOL = "omega-swarm/v1" as const;

/** Default maximum direct children per fractal lead node before spawning sub-leads. */
export const DEFAULT_BRANCHING_FACTOR = 12;

/** Maximum supported depth for fractal holonic swarm trees. */
export const DEFAULT_MAX_DEPTH = 8;

/** Micro-USD precision factor (`1 USD = 1_000_000n micro-USD`). */
export const MICRO_USD_PER_USD = 1_000_000n;

/** Lifecycle state of a single node inside a fractal swarm. */
export type SwarmNodeState =
  "pending" | "running" | "waiting" | "hibernated" | "completed" | "failed" | "pruned" | "halted";

/** Functional role of a node inside the holonic hierarchy. */
export type SwarmNodeKind = "root" | "department" | "squad-lead" | "worker" | "verifier";

/** Model cost/capability tier assigned to a role or node. */
export type SwarmModelTier = "auto-cheap" | "balanced" | "frontier" | "cross-model-verifier";

/** Supported CPU architectures for placement affinity. */
export type ComputeArch = "arm64" | "amd64";

/** Supported operating systems for placement affinity. */
export type ComputeOs = "darwin" | "linux" | "windows";

/** Host/sandbox sharing mode for compute placement. */
export type ComputeSharingMode = "shared-with-parent" | "shared-pool" | "dedicated";

/** Workspace isolation strategy on a compute target. */
export type ComputeWorktreeMode = "isolated-branch" | "shared-readonly";

/** Supported compute provider kinds across local, own-machine, cloud, and sandbox backends. */
export type ComputeProviderKind =
  | "local-worktree"
  | "shared-host"
  | "docker-gvisor"
  | "remote-node"
  | "e2b"
  | "daytona"
  | "modal"
  | "kubernetes"
  | "omega-sandbox";

/** Kubernetes-style compute placement selector for a swarm node or role. */
export interface PlacementAffinity {
  readonly arch?: ComputeArch | undefined;
  readonly os?: ComputeOs | undefined;
  readonly sharing?: ComputeSharingMode | undefined;
  readonly worktree?: ComputeWorktreeMode | undefined;
  readonly preferredProviders?: readonly ComputeProviderKind[] | undefined;
  readonly minCpuCores?: number | undefined;
  readonly minMemoryMb?: number | undefined;
  readonly requireGpu?: boolean | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

/** O(1) rolled-up counters maintained incrementally on every ancestor node. */
export interface NodeRollup {
  totalDescendants: number;
  activeDescendants: number;
  waitingDescendants: number;
  hibernatedDescendants: number;
  completedDescendants: number;
  failedDescendants: number;
  prunedDescendants: number;
  verifiedProofs: number;
  failedProofs: number;
  maxSubtreeDepth: number;
}

/** Compact per-node state stored by `FractalSwarmEngine` for 1M-node scale. */
export interface FractalNodeRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly kind: SwarmNodeKind;
  readonly role: string;
  readonly label: string;
  readonly modelTier: SwarmModelTier;
  state: SwarmNodeState;
  readonly children: string[];
  readonly placement?: PlacementAffinity | undefined;
  computeNodeId?: string | undefined;
  computeProvider?: ComputeProviderKind | undefined;
  digest: string;
  readonly createdAtMs: number;
  updatedAtMs: number;
  readonly rollup: NodeRollup;
}

/** Top-level swarm metadata record. */
export interface SwarmRecord {
  readonly id: string;
  readonly label: string;
  readonly objective: string;
  readonly rootNodeId: string;
  readonly branchingFactor: number;
  readonly maxDepth: number;
  readonly createdAtMs: number;
  updatedAtMs: number;
  state: "active" | "paused" | "hibernated" | "completed" | "halted";
  readonly blueprintId?: string | undefined;
}

/** Durable append-only swarm event kinds for replay and checkpointing. */
export type SwarmEventKind =
  | "swarm.created"
  | "node.spawned"
  | "node.state"
  | "node.digest"
  | "node.pruned"
  | "swarm.expanded"
  | "swarm.scaled"
  | "swarm.hibernated"
  | "swarm.resumed"
  | "swarm.halted"
  | "swarm.checkpoint";

/** Single immutable event persisted by an `EventStore`. */
export interface SwarmEvent {
  readonly seq: number;
  readonly eventId: string;
  readonly swarmId: string;
  readonly kind: SwarmEventKind;
  readonly timestampMs: number;
  readonly nodeId?: string | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Pluggable durable event store contract (InMemory, NDJSON file, JetStream/Postgres). */
export interface SwarmEventStore {
  append(event: Omit<SwarmEvent, "seq">): SwarmEvent;
  read(swarmId: string, sinceSeq?: number, limit?: number): readonly SwarmEvent[];
  latestSeq(swarmId: string): number;
  listSwarmIds(): readonly string[];
}

/** Snapshot checkpoint for fast warm recovery and deterministic replay. */
export interface SwarmCheckpoint {
  readonly checkpointId: string;
  readonly swarmId: string;
  readonly atSeq: number;
  readonly createdAtMs: number;
  readonly nodeCount: number;
  readonly state: SwarmRecord["state"];
  readonly digestSha256: string;
}

/** Status badge attached to scoped squad message-board entries. */
export type BoardBadge = "[done]" | "[VERIFIED PASS]" | "[HITL]" | "[blocked]" | "[handover]";

/** Single message stored on a scoped squad board (`board/<swarmId>/<scopeNodeId>`). */
export interface BoardMessage {
  readonly seq: number;
  readonly messageId: string;
  readonly boardKey: string;
  readonly swarmId: string;
  readonly scopeNodeId: string;
  readonly authorNodeId: string;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly badges: readonly BoardBadge[];
  readonly timestampMs: number;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/** Hierarchical budget ledger account for one node in a swarm tree. */
export interface BudgetAccountSnapshot {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly allocatedMicroUsd: bigint;
  readonly subLeasedMicroUsd: bigint;
  readonly reservedMicroUsd: bigint;
  readonly spentMicroUsd: bigint;
  readonly availableMicroUsd: bigint;
}

/** Active budget reservation ticket settled or released after an operation. */
export interface BudgetReservation {
  readonly reservationId: string;
  readonly nodeId: string;
  readonly amountMicroUsd: bigint;
  readonly createdAtMs: number;
  readonly settled: boolean;
}

/** Semantic file or symbol lease entry held by a worker node. */
export interface FileLease {
  readonly leaseId: string;
  readonly swarmId: string;
  readonly holderNodeId: string;
  readonly pathPattern: string;
  readonly symbols: readonly string[];
  readonly mode: "exclusive" | "shared-read";
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

/** Detected conflict between two requested or active file leases. */
export interface LeaseConflict {
  readonly requestedPath: string;
  readonly conflictingLeaseId: string;
  readonly conflictingHolderNodeId: string;
  readonly conflictingPath: string;
  readonly overlappingSymbols: readonly string[];
  readonly reason: string;
}

/** Candidate patch submission used for speculative merge-wave planning. */
export interface MergeCandidate {
  readonly candidateId: string;
  readonly workerNodeId: string;
  readonly touchedPaths: readonly string[];
  readonly touchedSymbols?: readonly string[] | undefined;
  readonly priority?: number | undefined;
  readonly verified: boolean;
}

/** Ordered conflict-free wave of patches that can merge speculatively in parallel. */
export interface MergeWave {
  readonly waveIndex: number;
  readonly candidates: readonly MergeCandidate[];
  readonly touchedPaths: readonly string[];
}

/** Versioned document stored inside `SwarmDrive`. */
export interface DriveEntry {
  readonly path: string;
  readonly version: number;
  readonly content: string;
  readonly contentType: string;
  readonly sha256: string;
  readonly updatedBy: string;
  readonly updatedAtMs: number;
  readonly tags: readonly string[];
}

/** Four-way acceptance outcome aligned with Omega's `verification-gate.ts`. */
export type SwarmAcceptanceKind = "verified" | "abstain-accept" | "keep-trying" | "failed";

/** Input bits for fail-closed verification acceptance gating. */
export interface SwarmAcceptanceInput {
  readonly passed: boolean;
  readonly strongVerified: boolean;
  readonly strongChecksExpected: boolean;
}

/** Gate decision matching Omega's `decideAcceptance` semantics. */
export interface SwarmAcceptanceDecision {
  readonly accept: boolean;
  readonly kind: SwarmAcceptanceKind;
  readonly reason: string;
}

/** Single verification check receipt inside a blind-verifier `ProofPack`. */
export interface VerificationCheckReceipt {
  readonly checkName: string;
  readonly command?: string | undefined;
  readonly passed: boolean;
  readonly strong: boolean;
  readonly durationMs: number;
  readonly summary: string;
}

/** Tamper-evident, SHA-256-sealed blind verifier receipt. */
export interface ProofPack {
  readonly protocol: typeof OMEGA_SWARM_PROTOCOL;
  readonly proofId: string;
  readonly swarmId: string;
  readonly taskId: string;
  readonly writerNodeId: string;
  readonly verifierNodeId: string;
  readonly artifactHashes: Readonly<Record<string, string>>;
  readonly checks: readonly VerificationCheckReceipt[];
  readonly acceptance: SwarmAcceptanceDecision;
  readonly confidenceScore: number;
  readonly createdAtMs: number;
  readonly sealSha256: string;
  readonly signatureHmac?: string | undefined;
}

/** Registered compute node inside the universal run-anywhere compute mesh. */
export interface ComputeNodeDescriptor {
  readonly nodeId: string;
  readonly label: string;
  readonly provider: ComputeProviderKind;
  readonly arch: ComputeArch;
  readonly os: ComputeOs;
  readonly sharing: ComputeSharingMode;
  readonly maxSlots: number;
  readonly usedSlots: number;
  readonly cpuCores: number;
  readonly memoryMb: number;
  readonly hasGpu: boolean;
  readonly endpointUrl?: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly healthy: boolean;
  readonly lastHeartbeatMs: number;
}

/** Assignment binding a swarm node to a concrete compute target. */
export interface ComputeAssignment {
  readonly assignmentId: string;
  readonly swarmNodeId: string;
  readonly computeNodeId: string;
  readonly provider: ComputeProviderKind;
  readonly arch: ComputeArch;
  readonly os: ComputeOs;
  readonly sharing: ComputeSharingMode;
  readonly worktree: ComputeWorktreeMode;
  readonly assignedAtMs: number;
}

/** Command execution request dispatched through a `ComputeProvider`. */
export interface ComputeExecRequest {
  readonly assignmentId: string;
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Result of executing one command on a compute provider. */
export interface ComputeExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly provider: ComputeProviderKind;
  readonly computeNodeId: string;
}

/** Provider interface implemented by every local, shared, remote, and cloud sandbox backend. */
export interface ComputeProvider {
  readonly kind: ComputeProviderKind;
  readonly supportedArch: readonly ComputeArch[];
  readonly supportedOs: readonly ComputeOs[];
  readonly supportedSharing: readonly ComputeSharingMode[];
  provision(
    swarmNodeId: string,
    node: ComputeNodeDescriptor,
    affinity: PlacementAffinity,
  ): Promise<ComputeAssignment>;
  execute(assignment: ComputeAssignment, request: ComputeExecRequest): Promise<ComputeExecResult>;
  release(assignment: ComputeAssignment): Promise<void>;
}

/** Declarative role specification inside a squad of an `OrgBlueprint`. */
export interface OrgRoleSpec {
  readonly role: string;
  readonly count: number;
  readonly modelTier: SwarmModelTier;
  readonly budgetShareBps: number;
  readonly placement?: PlacementAffinity | undefined;
  readonly mcpTools?: readonly string[] | undefined;
  readonly memoryScope?: string | undefined;
  readonly isVerifier?: boolean | undefined;
}

/** Declarative squad inside a department of an `OrgBlueprint`. */
export interface OrgSquadSpec {
  readonly squadId: string;
  readonly label: string;
  readonly leadModelTier: SwarmModelTier;
  readonly budgetShareBps: number;
  readonly roles: readonly OrgRoleSpec[];
}

/** Declarative department inside an `OrgBlueprint`. */
export interface OrgDepartmentSpec {
  readonly departmentId: string;
  readonly label: string;
  readonly budgetShareBps: number;
  readonly squads: readonly OrgSquadSpec[];
}

/** Full declarative agent organization blueprint. */
export interface OrgBlueprint {
  readonly blueprintId: string;
  readonly label: string;
  readonly description: string;
  readonly defaultBudgetMicroUsd: bigint;
  readonly branchingFactor: number;
  readonly memoryNamespace: string;
  readonly departments: readonly OrgDepartmentSpec[];
}

/** Zoom 0 (1-line hyperscale command ribbon) projection payload. */
export interface Zoom0CommandBar {
  readonly protocol: typeof OMEGA_SWARM_PROTOCOL;
  readonly zoom: 0;
  readonly swarmId: string;
  readonly label: string;
  readonly state: SwarmRecord["state"];
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly waitingNodes: number;
  readonly hibernatedNodes: number;
  readonly completedNodes: number;
  readonly failedNodes: number;
  readonly maxDepth: number;
  readonly computeMix: Readonly<Record<string, number>>;
  readonly budgetAllocatedMicroUsd: string;
  readonly budgetSpentMicroUsd: string;
  readonly budgetReservedMicroUsd: string;
  readonly proofPassRate: number;
  readonly verifiedProofs: number;
  readonly failedProofs: number;
  readonly generatedAtMs: number;
}

/** Single row in a lazy-expanded Zoom 1 Org Tree page. */
export interface Zoom1TreeNodeSummary {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly kind: SwarmNodeKind;
  readonly role: string;
  readonly label: string;
  readonly state: SwarmNodeState;
  readonly modelTier: SwarmModelTier;
  readonly childCount: number;
  readonly digest: string;
  readonly computeProvider?: ComputeProviderKind | undefined;
  readonly computeNodeId?: string | undefined;
  readonly rollup: Readonly<NodeRollup>;
}

/** Zoom 1 (lazy-expanded rolled-up Org Tree page) projection payload. */
export interface Zoom1TreePage {
  readonly protocol: typeof OMEGA_SWARM_PROTOCOL;
  readonly zoom: 1;
  readonly swarmId: string;
  readonly parentId: string | null;
  readonly totalChildren: number;
  readonly items: readonly Zoom1TreeNodeSummary[];
  readonly nextCursor: number | null;
  readonly summary: Zoom0CommandBar;
}

/** Zoom 2 (scoped squad board + worker drill-in) projection payload. */
export interface Zoom2SquadBoard {
  readonly protocol: typeof OMEGA_SWARM_PROTOCOL;
  readonly zoom: 2;
  readonly swarmId: string;
  readonly scopeNodeId: string;
  readonly scopeNode: Zoom1TreeNodeSummary;
  readonly messages: readonly BoardMessage[];
  readonly latestSeq: number;
  readonly activeLeases: readonly FileLease[];
  readonly recentProofs: readonly ProofPack[];
  readonly budget?:
    | {
        readonly allocatedMicroUsd: string;
        readonly spentMicroUsd: string;
        readonly reservedMicroUsd: string;
        readonly availableMicroUsd: string;
      }
    | undefined;
}
