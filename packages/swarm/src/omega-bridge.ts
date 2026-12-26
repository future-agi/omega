/**
 * Native Omega Framework Bridge (`omega-bridge.ts`).
 *
 * Composes and elevates existing Omega primitives using pure structural TypeScript
 * contracts so `@omega/swarm` stays 100% standalone with zero external npm dependencies
 * while plugging natively into `@omega/core`, `@omega/sandbox-hosted-provider`, and
 * `@omega/memory` inside the monorepo.
 */

import { randomUUID } from "node:crypto";
import type { SwarmMemoryBackingStore, SwarmMemoryEntry } from "./codemode.js";
import type { FractalSwarmEngine } from "./fractal-engine.js";
import { ownField } from "./internal/own.js";
import type {
  ComputeAssignment,
  ComputeExecRequest,
  ComputeExecResult,
  ComputeNodeDescriptor,
  ComputeProvider,
  PlacementAffinity,
  ProofPack,
  SwarmAcceptanceDecision,
  SwarmAcceptanceInput,
  SwarmNodeKind,
  SwarmNodeState,
} from "./types.js";
import { decideSwarmAcceptance, failClosedSwarmResult } from "./verifier.js";

// ---------------------------------------------------------------------------
// 1. Core Society & Subagent Tree Structural Bridge
// ---------------------------------------------------------------------------

/** Structural mirror of `@omega/core`'s `AgentSocietyMember`. */
export interface OmegaSocietyMemberLike {
  readonly id?: string | undefined;
  readonly agentId?: string | undefined;
  readonly name?: string | undefined;
  readonly role: string;
  readonly authority?: string | undefined;
  readonly weight?: number | undefined;
}

/** Structural mirror of `@omega/core`'s `AgentSociety` / `SocietyNode`. */
export interface OmegaSocietyTreeLike {
  readonly id: string;
  readonly name?: string | undefined;
  readonly goal?: string | undefined;
  readonly charter?: string | undefined;
  readonly members?: readonly OmegaSocietyMemberLike[] | undefined;
  readonly subSocieties?: readonly OmegaSocietyTreeLike[] | undefined;
}

/** Structural mirror of `@omega/core`'s `SocietyTree` snapshot for TUI/Studio consumers. */
export interface OmegaSocietyTreeSnapshot {
  readonly protocol: "omega-society-tree/v0";
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly state: SwarmNodeState;
  readonly memberCount: number;
  readonly digest: string;
  readonly subSocieties: readonly OmegaSocietyTreeSnapshot[];
}

/** Import an `@omega/core` `AgentSociety` / `SocietyTree` into a `FractalSwarmEngine` swarm. */
export function importSocietyToSwarm(
  engine: FractalSwarmEngine,
  society: OmegaSocietyTreeLike,
  options?: {
    readonly budgetCapMicroUsd?: bigint | undefined;
    readonly branchingFactor?: number | undefined;
  },
): { readonly swarmId: string; readonly rootNodeId: string; readonly importedNodeCount: number } {
  const swarm = engine.createSwarm({
    label: ownField(society, "name") ?? society.id,
    objective: ownField(society, "goal") ?? ownField(society, "charter") ?? society.id,
    ...(ownField(options, "budgetCapMicroUsd") !== undefined
      ? { budgetCapMicroUsd: ownField(options, "budgetCapMicroUsd") }
      : {}),
    ...(ownField(options, "branchingFactor") !== undefined
      ? { branchingFactor: ownField(options, "branchingFactor") }
      : {}),
  });

  let imported = 1;

  const walk = (tree: OmegaSocietyTreeLike, parentNodeId: string): void => {
    const members = ownField(tree, "members") ?? [];
    for (const member of members) {
      const label =
        ownField(member, "name") ??
        ownField(member, "agentId") ??
        ownField(member, "id") ??
        member.role;
      const isVerifier =
        member.role.toLowerCase().includes("verif") || member.role.toLowerCase().includes("audit");
      const kind: SwarmNodeKind = isVerifier ? "verifier" : "worker";
      engine.spawnNode(swarm.id, {
        parentId: parentNodeId,
        kind,
        role: member.role,
        label,
        modelTier: isVerifier ? "cross-model-verifier" : "balanced",
      });
      imported += 1;
    }

    const children = ownField(tree, "subSocieties") ?? [];
    for (const child of children) {
      const subLead = engine.spawnNode(swarm.id, {
        parentId: parentNodeId,
        kind: "squad-lead",
        role: ownField(child, "charter") ?? "sub-society-lead",
        label: ownField(child, "name") ?? child.id,
        modelTier: "frontier",
      });
      imported += 1;
      walk(child, subLead.id);
    }
  };

  walk(society, swarm.rootNodeId);
  return { swarmId: swarm.id, rootNodeId: swarm.rootNodeId, importedNodeCount: imported };
}

/** Export a bounded subtree from `FractalSwarmEngine` as an `@omega/core` `SocietyTree` snapshot. */
export function exportSwarmToSocietyTreeSnapshot(
  engine: FractalSwarmEngine,
  swarmId: string,
  nodeId?: string,
  maxDepth = 4,
): OmegaSocietyTreeSnapshot {
  const swarm = engine.getSwarm(swarmId);
  if (swarm === undefined) {
    throw new Error(`Unknown swarm: ${swarmId}`);
  }
  const startId = nodeId ?? swarm.rootNodeId;

  const build = (currentId: string, remainingDepth: number): OmegaSocietyTreeSnapshot => {
    const record = engine.getNode(swarmId, currentId);
    if (record === undefined) {
      throw new Error(`Unknown swarm node: ${currentId}`);
    }
    const subSocieties: OmegaSocietyTreeSnapshot[] = [];
    if (remainingDepth > 0) {
      for (const childId of record.children) {
        subSocieties.push(build(childId, remainingDepth - 1));
      }
    }
    return {
      protocol: "omega-society-tree/v0",
      id: record.id,
      label: record.label,
      role: record.role,
      state: record.state,
      memberCount: 1 + record.rollup.totalDescendants,
      digest: record.digest,
      subSocieties,
    };
  };

  return build(startId, maxDepth);
}

// ---------------------------------------------------------------------------
// 2. Omega SandboxProvider Structural Bridge (`@omega/core` / `@omega/sandbox-hosted-provider`)
// ---------------------------------------------------------------------------

/** Structural mirror of `@omega/core`'s `SandboxWorkspace`. */
export interface OmegaSandboxWorkspaceLike {
  readonly id: string;
  readonly rootDir: string;
  readonly providerId: string;
  readonly createdAt: string;
}

/** Structural mirror of `@omega/core`'s `SandboxExecResult`. */
export interface OmegaSandboxExecResultLike {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs?: number | undefined;
}

/** Structural mirror of `@omega/core`'s `SandboxProvider` (Local, Docker, Daytona, E2B, Modal). */
export interface OmegaSandboxProviderLike {
  readonly kind: string;
  createWorkspace(spec?: {
    readonly label?: string | undefined;
  }): Promise<OmegaSandboxWorkspaceLike>;
  exec(
    workspace: OmegaSandboxWorkspaceLike,
    input: {
      readonly command: string;
      readonly args?: readonly string[] | undefined;
      readonly cwd?: string | undefined;
      readonly timeoutMs?: number | undefined;
    },
  ): Promise<OmegaSandboxExecResultLike>;
  destroyWorkspace(workspace: OmegaSandboxWorkspaceLike): Promise<void>;
}

/** Wrap any `@omega/core` / `@omega/sandbox-hosted-provider` `SandboxProvider` as a `ComputeProvider`. */
export function fromOmegaSandboxProvider(
  sandboxProvider: OmegaSandboxProviderLike,
): ComputeProvider {
  const workspaces = new Map<string, OmegaSandboxWorkspaceLike>();

  return {
    kind: "omega-sandbox",
    supportedArch: ["arm64", "amd64"],
    supportedOs: ["linux", "darwin"],
    supportedSharing: ["dedicated", "shared-pool"],
    async provision(
      swarmNodeId: string,
      node: ComputeNodeDescriptor,
      affinity: PlacementAffinity,
    ): Promise<ComputeAssignment> {
      const ws = await sandboxProvider.createWorkspace({ label: `swarm-${swarmNodeId}` });
      const assignmentId = `assign_omega_sbx_${randomUUID()}`;
      workspaces.set(assignmentId, ws);
      return {
        assignmentId,
        swarmNodeId,
        computeNodeId: node.nodeId,
        provider: "omega-sandbox",
        arch: node.arch,
        os: node.os,
        sharing: node.sharing,
        worktree: ownField(affinity, "worktree") ?? "isolated-branch",
        assignedAtMs: Date.now(),
      };
    },
    async execute(
      assignment: ComputeAssignment,
      request: ComputeExecRequest,
    ): Promise<ComputeExecResult> {
      const ws = workspaces.get(assignment.assignmentId);
      if (ws === undefined) {
        throw new Error(`No sandbox workspace bound to assignment ${assignment.assignmentId}`);
      }
      const start = performance.now();
      const res = await sandboxProvider.exec(ws, {
        command: request.command,
        ...(request.args !== undefined ? { args: request.args } : {}),
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      });
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: ownField(res, "durationMs") ?? Number((performance.now() - start).toFixed(3)),
        provider: "omega-sandbox",
        computeNodeId: assignment.computeNodeId,
      };
    },
    async release(assignment: ComputeAssignment): Promise<void> {
      const ws = workspaces.get(assignment.assignmentId);
      if (ws === undefined) return;
      workspaces.delete(assignment.assignmentId);
      await sandboxProvider.destroyWorkspace(ws);
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Omega Memory (`@omega/memory` BAR-Mem) Structural Bridge
// ---------------------------------------------------------------------------

/** Structural mirror of `@omega/memory`'s `MemoryStore` put/search surface. */
export interface OmegaMemoryStoreLike {
  put(record: {
    readonly id: string;
    readonly namespace: string;
    readonly content: string;
    readonly tags?: readonly string[] | undefined;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  }): Promise<unknown> | unknown;
  search?(query: {
    readonly namespace?: string | undefined;
    readonly text: string;
    readonly limit?: number | undefined;
  }):
    | Promise<
        readonly {
          readonly id: string;
          readonly content: string;
          readonly tags?: readonly string[] | undefined;
        }[]
      >
    | readonly {
        readonly id: string;
        readonly content: string;
        readonly tags?: readonly string[] | undefined;
      }[];
}

/** Adapt an `@omega/memory` store into a `SwarmMemoryBackingStore`. */
export function fromOmegaMemoryStore(store: OmegaMemoryStoreLike): SwarmMemoryBackingStore {
  return {
    async put(entry: SwarmMemoryEntry): Promise<void> {
      await store.put({
        id: entry.entryId,
        namespace: entry.memoryScope,
        content: entry.summary,
        tags: [...entry.tags, entry.kind],
        metadata: {
          confidence: entry.confidence,
          uses: entry.uses,
          successes: entry.successes,
        },
      });
    },
    async query(
      memoryScope: string,
      queryText: string,
      limit: number,
    ): Promise<readonly SwarmMemoryEntry[]> {
      if (typeof store.search !== "function") {
        return [];
      }
      const rows = await store.search({
        namespace: memoryScope,
        text: queryText,
        limit,
      });
      const now = Date.now();
      return rows.map((row) => ({
        entryId: row.id,
        memoryScope,
        kind: "semantic",
        summary: row.content,
        tags: [...(ownField(row, "tags") ?? [])],
        confidence: 0.75,
        uses: 0,
        successes: 0,
        createdAtMs: now,
        updatedAtMs: now,
      }));
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Omega `verification-gate.ts` Structural Bridge
// ---------------------------------------------------------------------------

/** Evaluate an `@omega/core` `AcceptanceInput` using fail-closed `verification-gate.ts` semantics. */
export function evaluateOmegaVerificationGate(input: SwarmAcceptanceInput): {
  readonly decision: SwarmAcceptanceDecision;
  readonly failClosed: SwarmAcceptanceInput & { readonly weakOnly?: boolean };
} {
  return {
    decision: decideSwarmAcceptance(input),
    failClosed: failClosedSwarmResult(input),
  };
}

/** Convert a sealed `ProofPack` back into an `@omega/core` `AcceptanceInput` triple. */
export function proofPackToOmegaAcceptanceInput(proof: ProofPack): SwarmAcceptanceInput {
  const passed = proof.checks.length > 0 && proof.checks.every((c) => c.passed);
  const strongVerified = proof.checks.some((c) => c.strong && c.passed);
  const strongChecksExpected = proof.checks.some((c) => c.strong);
  return { passed, strongVerified, strongChecksExpected };
}

// ---------------------------------------------------------------------------
// 5. Omega AgentMessage & AgentNegotiationMove -> Squad Board Bridge
// ---------------------------------------------------------------------------

/** Structural mirror of `@omega/core`'s `AgentReference`. */
export interface OmegaAgentReferenceLike {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly agentId?: string | undefined;
  readonly name?: string | undefined;
}

/** Structural mirror of `@omega/core`'s `AgentMessage`. */
export interface OmegaAgentMessageLike {
  readonly id: string;
  readonly conversationId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly from: OmegaAgentReferenceLike;
  readonly to: OmegaAgentReferenceLike;
  readonly intent: string;
  readonly content: unknown;
  readonly contentSummary?: string | undefined;
  readonly priority?: string | undefined;
  readonly timestamp: string;
}

/** Structural mirror of `@omega/core`'s `AgentNegotiationMove`. */
export interface OmegaAgentNegotiationMoveLike {
  readonly id: string;
  readonly taskId?: string | undefined;
  readonly from: OmegaAgentReferenceLike;
  readonly to: OmegaAgentReferenceLike;
  readonly kind: string;
  readonly message?: string | undefined;
  readonly timestamp: string;
}

/** Normalized Squad Board post produced from an Omega message or negotiation move. */
export interface BridgedBoardEntry {
  readonly externalId: string;
  readonly authorId: string;
  readonly recipientId: string;
  readonly badge: "[done]" | "[blocked]" | "[handover]" | "[HITL]" | "[info]";
  readonly text: string;
  readonly taskId?: string | undefined;
  readonly timestamp: string;
}

/** Convert an `@omega/core` `AgentMessage` into a scoped Squad Board entry. */
export function bridgeAgentMessageToBoardPost(message: OmegaAgentMessageLike): BridgedBoardEntry {
  const intent = message.intent.toLowerCase();
  const badge: BridgedBoardEntry["badge"] = intent.includes("escalat")
    ? "[HITL]"
    : intent.includes("handoff") || intent.includes("delegate")
      ? "[handover]"
      : intent.includes("block") || intent.includes("reject")
        ? "[blocked]"
        : intent.includes("complete") || intent.includes("result")
          ? "[done]"
          : "[info]";
  const summary = ownField(message, "contentSummary");
  const body =
    summary ??
    (typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  const taskId = ownField(message, "taskId");
  return {
    externalId: message.id,
    authorId: message.from.id,
    recipientId: message.to.id,
    badge,
    text: `@${message.to.id} ${badge} ${body}`,
    ...(taskId !== undefined ? { taskId } : {}),
    timestamp: message.timestamp,
  };
}

/** Convert an `@omega/core` `AgentNegotiationMove` into a scoped Squad Board entry. */
export function bridgeNegotiationMoveToBoardPost(
  move: OmegaAgentNegotiationMoveLike,
): BridgedBoardEntry {
  const lower = move.kind.toLowerCase();
  const badge: BridgedBoardEntry["badge"] =
    lower === "accept" ? "[done]" : lower === "reject" ? "[blocked]" : "[handover]";
  const note = ownField(move, "message") ?? "";
  const taskId = ownField(move, "taskId");
  return {
    externalId: move.id,
    authorId: move.from.id,
    recipientId: move.to.id,
    badge,
    text: `@${move.to.id} ${badge} [${move.kind}] ${note}`.trim(),
    ...(taskId !== undefined ? { taskId } : {}),
    timestamp: move.timestamp,
  };
}
