import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { SwarmAcceptanceInput } from "../types.js";
import { decideSwarmAcceptance } from "../verifier.js";
import {
  MerkleProofEnvelope,
  type MerkleInclusionProof,
  type MerkleProofCard,
  type VerifierLeafReceipt,
} from "./merkle-proof.js";
import { ownField, sha256Hex } from "./own-fields.js";

const execFileAsync = promisify(execFile);

/**
 * Invention #6: Atomic Multi-Repo Swarm SAGA & 2-Phase Commit Coordinator
 * (`CrossRepoTransactionCoordinator`).
 *
 * Coordinates dependent changes across N independent git repositories using topological wave
 * ordering, SHA-256 cross-repo interface contract pins, 2-phase prepare/commit, automatic
 * reverse-wave SAGA rollback on any downstream failure, and a tamper-evident Cross-Repo Merkle
 * Bundle Receipt verifiable in O(log N).
 */

export interface RepoPrepareContext {
  readonly sagaId: string;
  readonly repoId: string;
  readonly repoPath: string;
  readonly waveIndex: number;
  /** Verified SHA-256 contract hashes emitted by upstream repositories in earlier waves. */
  readonly upstreamContractPins: ReadonlyMap<string, string>;
}

export interface RepoPrepareOutput extends SwarmAcceptanceInput {
  readonly branchName: string;
  readonly commitSha: string;
  readonly contractPayload: unknown;
  readonly testDigest: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly costMicroUsd: bigint;
  readonly summary: string;
}

export interface RepoCommitContext {
  readonly sagaId: string;
  readonly repoId: string;
  readonly repoPath: string;
  readonly prepared: RepoPrepareOutput;
  readonly contractHash: string;
}

export interface RepoCommitOutput {
  readonly mergedCommitSha: string;
  readonly targetBranch: string;
}

export interface RepoRollbackContext {
  readonly sagaId: string;
  readonly repoId: string;
  readonly repoPath: string;
  readonly prepared?: RepoPrepareOutput;
  readonly committed?: RepoCommitOutput;
  readonly reason: string;
}

export interface CrossRepoParticipant {
  readonly repoId: string;
  readonly repoPath: string;
  readonly dependsOn?: readonly string[];
  readonly contractVersion?: string;
  readonly prepare: (ctx: RepoPrepareContext) => Promise<RepoPrepareOutput>;
  readonly commit: (ctx: RepoCommitContext) => Promise<RepoCommitOutput>;
  readonly rollback: (ctx: RepoRollbackContext) => Promise<void>;
}

export interface CrossRepoWave {
  readonly waveIndex: number;
  readonly repoIds: readonly string[];
}

export interface CrossRepoParticipantReceipt {
  readonly repoId: string;
  readonly repoPath: string;
  readonly waveIndex: number;
  readonly phaseStatus: "prepared" | "committed" | "failed" | "rolled-back" | "skipped";
  readonly branchName?: string;
  readonly preparedCommitSha?: string;
  readonly mergedCommitSha?: string;
  readonly contractHash?: string;
  readonly blindVerified?: boolean;
  readonly acceptanceKind?: "verified" | "abstain-accept" | "keep-trying" | "failed";
  readonly error?: string;
}

export interface CrossRepoMerkleBundle {
  readonly sagaId: string;
  readonly merkleRoot: string;
  readonly leafCount: number;
  readonly proofCard: MerkleProofCard;
  readonly proofsByRepo: Readonly<Record<string, MerkleInclusionProof>>;
  readonly receiptsByRepo: Readonly<Record<string, VerifierLeafReceipt>>;
}

export interface CrossRepoSagaResult {
  readonly sagaId: string;
  readonly outcome: "committed" | "rolled-back";
  readonly waves: readonly CrossRepoWave[];
  readonly participants: readonly CrossRepoParticipantReceipt[];
  readonly rolledBackRepoIds: readonly string[];
  readonly rollbackErrors: readonly { readonly repoId: string; readonly error: string }[];
  readonly failedRepoId?: string;
  readonly failureReason?: string;
  readonly contractPins: Readonly<Record<string, string>>;
  readonly merkleBundle?: CrossRepoMerkleBundle;
  readonly durationMs: number;
}

export interface CrossRepoCoordinatorOptions {
  readonly signingKey?: Buffer | string;
}

/**
 * Compute topological execution waves across repositories using Kahn's algorithm.
 * Throws if an unknown dependency is referenced or if a dependency cycle exists.
 */
export function planCrossRepoWaves(
  participants: readonly CrossRepoParticipant[],
): readonly CrossRepoWave[] {
  const byId = new Map<string, CrossRepoParticipant>();
  for (const participant of participants) {
    if (byId.has(participant.repoId)) {
      throw new Error(`duplicate repository participant "${participant.repoId}"`);
    }
    byId.set(participant.repoId, participant);
  }

  const dependents = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const participant of participants) {
    dependents.set(participant.repoId, new Set<string>());
    inDegree.set(participant.repoId, 0);
  }

  for (const participant of participants) {
    const deps = participant.dependsOn ?? [];
    for (const upstreamId of deps) {
      if (!byId.has(upstreamId)) {
        throw new Error(
          `repository "${participant.repoId}" depends on unknown repository "${upstreamId}"`,
        );
      }
      if (upstreamId === participant.repoId) {
        throw new Error(`repository "${participant.repoId}" cannot depend on itself`);
      }
      const downstreamSet = dependents.get(upstreamId);
      if (downstreamSet !== undefined && !downstreamSet.has(participant.repoId)) {
        downstreamSet.add(participant.repoId);
        inDegree.set(participant.repoId, (inDegree.get(participant.repoId) ?? 0) + 1);
      }
    }
  }

  const waves: CrossRepoWave[] = [];
  let frontier = [...byId.keys()]
    .filter((id) => (inDegree.get(id) ?? 0) === 0)
    .sort();
  let scheduledCount = 0;

  while (frontier.length > 0) {
    const waveIndex = waves.length;
    waves.push({ waveIndex, repoIds: frontier });
    scheduledCount += frontier.length;

    const nextFrontier: string[] = [];
    for (const id of frontier) {
      const nextSet = dependents.get(id);
      if (nextSet === undefined) continue;
      for (const childId of nextSet) {
        const nextDeg = (inDegree.get(childId) ?? 1) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) {
          nextFrontier.push(childId);
        }
      }
    }
    frontier = nextFrontier.sort();
  }

  if (scheduledCount !== participants.length) {
    const cyclic = [...byId.keys()]
      .filter((id) => (inDegree.get(id) ?? 0) > 0)
      .sort();
    throw new Error(`cross-repo dependency cycle detected involving: ${cyclic.join(", ")}`);
  }

  return waves;
}

/**
 * Independently verify every repository's inclusion proof in a Cross-Repo Merkle Bundle.
 */
export function verifyCrossRepoMerkleBundle(bundle: CrossRepoMerkleBundle): boolean {
  const repoIds = Object.keys(bundle.receiptsByRepo).sort();
  if (repoIds.length !== bundle.leafCount || repoIds.length === 0) {
    return false;
  }
  for (const repoId of repoIds) {
    const receipt = ownField(bundle.receiptsByRepo, repoId);
    const proof = ownField(bundle.proofsByRepo, repoId);
    if (receipt === undefined || proof === undefined) {
      return false;
    }
    if (!MerkleProofEnvelope.verifyInclusionProof(receipt, proof, bundle.merkleRoot)) {
      return false;
    }
  }
  return bundle.proofCard.acceptedForMerge && bundle.proofCard.merkleRoot === bundle.merkleRoot;
}

export class CrossRepoTransactionCoordinator {
  private readonly signingKey?: Buffer | string;

  constructor(options?: CrossRepoCoordinatorOptions) {
    const key = ownField(options, "signingKey");
    if (key !== undefined) {
      this.signingKey = key;
    }
  }

  /**
   * Execute an atomic 2-phase SAGA across all participating repositories.
   */
  async execute(participants: readonly CrossRepoParticipant[]): Promise<CrossRepoSagaResult> {
    const startMs = performance.now();
    const sagaId = `saga-${randomUUID()}`;
    const waves = planCrossRepoWaves(participants);

    const byId = new Map<string, CrossRepoParticipant>();
    const waveOfRepo = new Map<string, number>();
    for (const participant of participants) {
      byId.set(participant.repoId, participant);
    }
    for (const wave of waves) {
      for (const repoId of wave.repoIds) {
        waveOfRepo.set(repoId, wave.waveIndex);
      }
    }

    const preparedById = new Map<string, RepoPrepareOutput>();
    const committedById = new Map<string, RepoCommitOutput>();
    const contractPinMap = new Map<string, string>();
    const receiptById = new Map<string, CrossRepoParticipantReceipt>();
    const preparedOrder: string[] = [];

    let failedRepoId: string | undefined;
    let failureReason: string | undefined;

    // Phase 1: Topological Prepare + Blind Verification + Contract Pinning.
    for (const wave of waves) {
      const wavePromises = wave.repoIds.map(async (repoId) => {
        const participant = byId.get(repoId);
        if (participant === undefined) return;

        const upstreamPins = new Map<string, string>();
        for (const depId of participant.dependsOn ?? []) {
          const pin = contractPinMap.get(depId);
          if (pin !== undefined) {
            upstreamPins.set(depId, pin);
          }
        }

        try {
          const prepared = await participant.prepare({
            sagaId,
            repoId,
            repoPath: participant.repoPath,
            waveIndex: wave.waveIndex,
            upstreamContractPins: upstreamPins,
          });

          const blindOk = prepared.authorId !== prepared.verifierId;
          const acceptance = decideSwarmAcceptance(prepared);
          const contractHash = sha256Hex({
            repoId,
            contractVersion: participant.contractVersion ?? "v1",
            contractPayload: prepared.contractPayload,
          });

          if (!blindOk || !acceptance.accept) {
            const reason = !blindOk
              ? `blind-verifier violation on ${repoId}: author cannot verify own commit`
              : `verification rejected on ${repoId} (${acceptance.kind}): ${acceptance.reason}`;
            preparedById.set(repoId, prepared);
            preparedOrder.push(repoId);
            receiptById.set(repoId, {
              repoId,
              repoPath: participant.repoPath,
              waveIndex: wave.waveIndex,
              phaseStatus: "failed",
              branchName: prepared.branchName,
              preparedCommitSha: prepared.commitSha,
              contractHash,
              blindVerified: blindOk,
              acceptanceKind: blindOk ? acceptance.kind : "failed",
              error: reason,
            });
            if (failedRepoId === undefined) {
              failedRepoId = repoId;
              failureReason = reason;
            }
            return;
          }

          preparedById.set(repoId, prepared);
          preparedOrder.push(repoId);
          contractPinMap.set(repoId, contractHash);
          receiptById.set(repoId, {
            repoId,
            repoPath: participant.repoPath,
            waveIndex: wave.waveIndex,
            phaseStatus: "prepared",
            branchName: prepared.branchName,
            preparedCommitSha: prepared.commitSha,
            contractHash,
            blindVerified: true,
            acceptanceKind: acceptance.kind,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          receiptById.set(repoId, {
            repoId,
            repoPath: participant.repoPath,
            waveIndex: wave.waveIndex,
            phaseStatus: "failed",
            error: msg,
          });
          if (failedRepoId === undefined) {
            failedRepoId = repoId;
            failureReason = `prepare failed on ${repoId}: ${msg}`;
          }
        }
      });

      await Promise.all(wavePromises);
      if (failedRepoId !== undefined) {
        break;
      }
    }

    // Phase 2: Commit wave-by-wave if every repository prepared cleanly.
    if (failedRepoId === undefined) {
      for (const wave of waves) {
        for (const repoId of wave.repoIds) {
          const participant = byId.get(repoId);
          const prepared = preparedById.get(repoId);
          const contractHash = contractPinMap.get(repoId);
          if (participant === undefined || prepared === undefined || contractHash === undefined) {
            continue;
          }
          try {
            const committed = await participant.commit({
              sagaId,
              repoId,
              repoPath: participant.repoPath,
              prepared,
              contractHash,
            });
            committedById.set(repoId, committed);
            const prev = receiptById.get(repoId);
            receiptById.set(repoId, {
              ...(prev ?? {
                repoId,
                repoPath: participant.repoPath,
                waveIndex: wave.waveIndex,
              }),
              phaseStatus: "committed",
              mergedCommitSha: committed.mergedCommitSha,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            failedRepoId = repoId;
            failureReason = `commit failed on ${repoId}: ${msg}`;
            const prev = receiptById.get(repoId);
            receiptById.set(repoId, {
              ...(prev ?? {
                repoId,
                repoPath: participant.repoPath,
                waveIndex: wave.waveIndex,
              }),
              phaseStatus: "failed",
              error: msg,
            });
            break;
          }
        }
        if (failedRepoId !== undefined) {
          break;
        }
      }
    }

    // Automatic Reverse-Wave SAGA Rollback if ANY prepare or commit failed.
    const rolledBackRepoIds: string[] = [];
    const rollbackErrors: { readonly repoId: string; readonly error: string }[] = [];

    if (failedRepoId !== undefined) {
      const reason = failureReason ?? `saga aborted due to ${failedRepoId}`;
      const rollbackTargets = [...new Set(preparedOrder)].reverse();
      for (const repoId of rollbackTargets) {
        const participant = byId.get(repoId);
        if (participant === undefined) continue;
        const prepared = preparedById.get(repoId);
        const committed = committedById.get(repoId);
        try {
          await participant.rollback({
            sagaId,
            repoId,
            repoPath: participant.repoPath,
            ...(prepared !== undefined ? { prepared } : {}),
            ...(committed !== undefined ? { committed } : {}),
            reason,
          });
          rolledBackRepoIds.push(repoId);
          const prev = receiptById.get(repoId);
          if (prev !== undefined && repoId !== failedRepoId) {
            receiptById.set(repoId, { ...prev, phaseStatus: "rolled-back" });
          }
        } catch (err) {
          rollbackErrors.push({
            repoId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const finalParticipants = participants.map((p): CrossRepoParticipantReceipt => {
        const existing = receiptById.get(p.repoId);
        if (existing !== undefined) return existing;
        return {
          repoId: p.repoId,
          repoPath: p.repoPath,
          waveIndex: waveOfRepo.get(p.repoId) ?? 0,
          phaseStatus: "skipped",
        };
      });

      const pinsObj = Object.create(null) as Record<string, string>;
      for (const [k, v] of contractPinMap.entries()) {
        pinsObj[k] = v;
      }

      return {
        sagaId,
        outcome: "rolled-back",
        waves,
        participants: finalParticipants,
        rolledBackRepoIds,
        rollbackErrors,
        failedRepoId,
        ...(failureReason !== undefined ? { failureReason } : {}),
        contractPins: pinsObj,
        durationMs: Number((performance.now() - startMs).toFixed(2)),
      };
    }

    // Build Cross-Repo Merkle Proof Bundle across every committed repository receipt.
    const orderedRepoIds = waves.flatMap((w) => w.repoIds);
    const leafReceipts: VerifierLeafReceipt[] = [];
    const receiptsByRepo = Object.create(null) as Record<string, VerifierLeafReceipt>;

    for (const repoId of orderedRepoIds) {
      const prepared = preparedById.get(repoId);
      const committed = committedById.get(repoId);
      const contractHash = contractPinMap.get(repoId);
      if (prepared === undefined || committed === undefined || contractHash === undefined) {
        continue;
      }
      const leaf: VerifierLeafReceipt = {
        receiptId: `xrepo-${sagaId}-${repoId}`,
        nodeId: repoId,
        authorId: prepared.authorId,
        verifierId: prepared.verifierId,
        passed: prepared.passed,
        strongVerified: prepared.strongVerified,
        strongChecksExpected: prepared.strongChecksExpected,
        diffDigest: sha256Hex({
          repoId,
          preparedCommitSha: prepared.commitSha,
          mergedCommitSha: committed.mergedCommitSha,
          targetBranch: committed.targetBranch,
          contractHash,
        }),
        testDigest: prepared.testDigest,
        costMicroUsd: prepared.costMicroUsd,
        summary: `${repoId}: ${prepared.summary}`,
      };
      leafReceipts.push(leaf);
      receiptsByRepo[repoId] = leaf;
    }

    const envelope = MerkleProofEnvelope.build(sagaId, leafReceipts);
    const proofsByRepo = Object.create(null) as Record<string, MerkleInclusionProof>;
    for (let i = 0; i < orderedRepoIds.length; i += 1) {
      const repoId = orderedRepoIds[i];
      if (repoId === undefined) continue;
      proofsByRepo[repoId] = envelope.generateInclusionProof(i);
    }

    const proofCard = envelope.sealProofCard(
      this.signingKey !== undefined ? { signingKey: this.signingKey } : undefined,
    );

    const merkleBundle: CrossRepoMerkleBundle = {
      sagaId,
      merkleRoot: envelope.merkleRoot,
      leafCount: envelope.leafCount,
      proofCard,
      proofsByRepo,
      receiptsByRepo,
    };

    const pinsObj = Object.create(null) as Record<string, string>;
    for (const [k, v] of contractPinMap.entries()) {
      pinsObj[k] = v;
    }

    const finalParticipants = participants
      .map((p) => receiptById.get(p.repoId))
      .filter((r): r is CrossRepoParticipantReceipt => r !== undefined);

    return {
      sagaId,
      outcome: "committed",
      waves,
      participants: finalParticipants,
      rolledBackRepoIds: [],
      rollbackErrors: [],
      contractPins: pinsObj,
      merkleBundle,
      durationMs: Number((performance.now() - startMs).toFixed(2)),
    };
  }
}

/**
 * Execute a git command cleanly inside `repoPath` and return trimmed stdout.
 */
export async function runGitCommand(repoPath: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repoPath, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Omega Swarm Saga",
      GIT_AUTHOR_EMAIL: "oss@futureagi.com",
      GIT_COMMITTER_NAME: "Omega Swarm Saga",
      GIT_COMMITTER_EMAIL: "oss@futureagi.com",
    },
  });
  return stdout.trim();
}

export interface GitSagaParticipantOptions {
  readonly repoId: string;
  readonly repoPath: string;
  readonly targetBranch?: string;
  readonly dependsOn?: readonly string[];
  readonly contractVersion?: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly applyAndVerify: (ctx: {
    readonly sagaId: string;
    readonly repoPath: string;
    readonly branchName: string;
    readonly upstreamContractPins: ReadonlyMap<string, string>;
  }) => Promise<{
    readonly commitMessage: string;
    readonly contractPayload: unknown;
    readonly testDigest: string;
    readonly passed: boolean;
    readonly strongVerified: boolean;
    readonly strongChecksExpected: boolean;
    readonly costMicroUsd: bigint;
    readonly summary: string;
  }>;
}

/**
 * Create a real Git-backed SAGA participant that prepares changes on a staging branch,
 * fast-forward/no-ff merges onto `targetBranch` on commit, and restores `targetBranch`
 * to its exact pre-SAGA commit SHA while deleting the staging branch on rollback.
 */
export function createGitRepoSagaParticipant(
  opts: GitSagaParticipantOptions,
): CrossRepoParticipant {
  const targetBranch = ownField(opts, "targetBranch") ?? "main";
  let originalHeadSha: string | undefined;

  return {
    repoId: opts.repoId,
    repoPath: opts.repoPath,
    ...(opts.dependsOn !== undefined ? { dependsOn: opts.dependsOn } : {}),
    ...(opts.contractVersion !== undefined ? { contractVersion: opts.contractVersion } : {}),
    async prepare(ctx): Promise<RepoPrepareOutput> {
      originalHeadSha = await runGitCommand(opts.repoPath, ["rev-parse", targetBranch]);
      const branchName = `saga/${ctx.sagaId.slice(0, 14)}/${opts.repoId}`;
      await runGitCommand(opts.repoPath, ["checkout", "-B", branchName, targetBranch]);

      const applied = await opts.applyAndVerify({
        sagaId: ctx.sagaId,
        repoPath: opts.repoPath,
        branchName,
        upstreamContractPins: ctx.upstreamContractPins,
      });

      await runGitCommand(opts.repoPath, ["add", "-A"]);
      await runGitCommand(opts.repoPath, ["commit", "--allow-empty", "-m", applied.commitMessage]);
      const commitSha = await runGitCommand(opts.repoPath, ["rev-parse", "HEAD"]);

      return {
        branchName,
        commitSha,
        contractPayload: applied.contractPayload,
        testDigest: applied.testDigest,
        authorId: opts.authorId,
        verifierId: opts.verifierId,
        passed: applied.passed,
        strongVerified: applied.strongVerified,
        strongChecksExpected: applied.strongChecksExpected,
        costMicroUsd: applied.costMicroUsd,
        summary: applied.summary,
      };
    },
    async commit(ctx): Promise<RepoCommitOutput> {
      await runGitCommand(opts.repoPath, ["checkout", targetBranch]);
      await runGitCommand(opts.repoPath, [
        "merge",
        "--no-ff",
        ctx.prepared.branchName,
        "-m",
        `merge(saga): ${opts.repoId} (${ctx.contractHash.slice(0, 12)})`,
      ]);
      const mergedCommitSha = await runGitCommand(opts.repoPath, ["rev-parse", "HEAD"]);
      await runGitCommand(opts.repoPath, ["branch", "-D", ctx.prepared.branchName]);
      return { mergedCommitSha, targetBranch };
    },
    async rollback(ctx): Promise<void> {
      await runGitCommand(opts.repoPath, ["checkout", targetBranch]);
      if (originalHeadSha !== undefined) {
        await runGitCommand(opts.repoPath, ["reset", "--hard", originalHeadSha]);
      }
      if (ctx.prepared !== undefined) {
        await runGitCommand(opts.repoPath, ["branch", "-D", ctx.prepared.branchName]).catch(
          () => undefined,
        );
      }
    },
  };
}
