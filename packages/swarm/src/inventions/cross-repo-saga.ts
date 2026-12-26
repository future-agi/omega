import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SwarmAcceptanceInput } from "../types.js";
import { decideSwarmAcceptance } from "../verifier.js";
import {
  MerkleProofEnvelope,
  type MerkleInclusionProof,
  type MerkleProofCard,
  type VerifierLeafReceipt,
} from "./merkle-proof.js";
import {
  codeUnitCompare,
  ownField,
  parseNonNegativeBigInt,
  regExpTest,
  sha256Hex,
} from "./own-fields.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/u;
const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/u;
const INHERITED_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SUPER_PREFIX",
]);

const activeRepoSagaLocks = new Set<string>();

/**
 * Invention #6: Atomic Multi-Repo Swarm SAGA & 2-Phase Commit Coordinator
 * (`CrossRepoTransactionCoordinator`).
 *
 * Coordinates dependent changes across N independent git repositories using topological wave
 * ordering, SHA-256 cross-repo interface contract pins, isolated temp git worktrees (never
 * mutating or clobbering uncommitted user work), compare-and-swap ref updates by exact
 * verified commit SHA, automatic reverse-wave SAGA rollback for every started participant,
 * honest rollback-failed reporting, and cryptographically verified Cross-Repo Merkle Bundles.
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

export type CrossRepoSagaOutcome = "committed" | "rolled-back" | "rollback-failed";

export interface CrossRepoSagaResult {
  readonly sagaId: string;
  readonly outcome: CrossRepoSagaOutcome;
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

function sanitizeRepoSlug(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    const isPunct = code === 45 || code === 46 || code === 95;
    out += isUpper || isLower || isDigit || isPunct ? (raw[i] ?? "_") : "_";
  }
  return out.length > 0 ? out : "repo";
}

function validateBranchName(branch: string): void {
  if (
    branch.length === 0 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    !regExpTest(SAFE_BRANCH_PATTERN, branch)
  ) {
    throw new Error(`invalid git targetBranch "${branch}"`);
  }
}

function sanitizeGitEnv(): NodeJS.ProcessEnv {
  const env = Object.create(null) as Record<string, string | undefined>;
  for (const key of Object.keys(process.env)) {
    if (!INHERITED_GIT_ENV_KEYS.has(key)) {
      env[key] = process.env[key];
    }
  }
  env.GIT_AUTHOR_NAME = "Omega Swarm Saga";
  env.GIT_AUTHOR_EMAIL = "oss@futureagi.com";
  env.GIT_COMMITTER_NAME = "Omega Swarm Saga";
  env.GIT_COMMITTER_EMAIL = "oss@futureagi.com";
  env.GIT_TERMINAL_PROMPT = "0";
  return env as NodeJS.ProcessEnv;
}

/**
 * Compute topological execution waves across repositories using Kahn's algorithm.
 * Rejects empty participant lists, duplicate repoIds, duplicate resolved repoPaths,
 * unknown dependencies, and dependency cycles fail-closed.
 */
export function planCrossRepoWaves(
  participants: readonly CrossRepoParticipant[],
): readonly CrossRepoWave[] {
  if (participants.length === 0) {
    throw new Error("cross-repo saga requires at least one repository participant");
  }

  const byId = new Map<string, CrossRepoParticipant>();
  const seenPaths = new Map<string, string>();
  for (const participant of participants) {
    if (byId.has(participant.repoId)) {
      throw new Error(`duplicate repository participant "${participant.repoId}"`);
    }
    const normalizedPath = resolve(participant.repoPath);
    const existingOwner = seenPaths.get(normalizedPath);
    if (existingOwner !== undefined) {
      throw new Error(
        `duplicate repository path "${normalizedPath}" shared by ` +
          `"${existingOwner}" and "${participant.repoId}"`,
      );
    }
    seenPaths.set(normalizedPath, participant.repoId);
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
    .sort(codeUnitCompare);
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
    frontier = nextFrontier.sort(codeUnitCompare);
  }

  if (scheduledCount !== participants.length) {
    const cyclic = [...byId.keys()]
      .filter((id) => (inDegree.get(id) ?? 0) > 0)
      .sort(codeUnitCompare);
    throw new Error(`cross-repo dependency cycle detected involving: ${cyclic.join(", ")}`);
  }

  return waves;
}

/**
 * Independently verify every repository's inclusion proof, receipt acceptance, unique leaf
 * indices, nodeId === repoId binding, proof-card tallies, and (when `signingKey` is supplied)
 * cryptographic HMAC-SHA256 signature on a Cross-Repo Merkle Bundle.
 */
export function verifyCrossRepoMerkleBundle(
  bundle: CrossRepoMerkleBundle,
  signingKey?: Buffer | string,
): boolean {
  if (bundle === null || typeof bundle !== "object") {
    return false;
  }
  const sagaId = ownField(bundle, "sagaId");
  const merkleRoot = ownField(bundle, "merkleRoot");
  const leafCount = ownField(bundle, "leafCount");
  const proofCard = ownField(bundle, "proofCard");
  const proofsByRepo = ownField(bundle, "proofsByRepo");
  const receiptsByRepo = ownField(bundle, "receiptsByRepo");

  if (
    typeof sagaId !== "string" ||
    sagaId.length === 0 ||
    typeof merkleRoot !== "string" ||
    !regExpTest(HEX_SHA256_PATTERN, merkleRoot) ||
    typeof leafCount !== "number" ||
    !Number.isInteger(leafCount) ||
    leafCount < 1 ||
    proofCard === null ||
    proofCard === undefined ||
    typeof proofCard !== "object" ||
    proofsByRepo === null ||
    proofsByRepo === undefined ||
    typeof proofsByRepo !== "object" ||
    receiptsByRepo === null ||
    receiptsByRepo === undefined ||
    typeof receiptsByRepo !== "object"
  ) {
    return false;
  }

  if (signingKey !== undefined && !MerkleProofEnvelope.verifyProofCard(proofCard, signingKey)) {
    return false;
  }

  const cardSignature = ownField(proofCard, "signature");
  const cardSwarmId = ownField(proofCard, "swarmId");
  const cardMerkleRoot = ownField(proofCard, "merkleRoot");
  const cardLeafCount = ownField(proofCard, "leafCount");
  const cardVerifiedCount = ownField(proofCard, "verifiedCount");
  const cardAbstainCount = ownField(proofCard, "abstainCount");
  const cardKeepTryingCount = ownField(proofCard, "keepTryingCount");
  const cardFailedCount = ownField(proofCard, "failedCount");
  const cardBlindViolations = ownField(proofCard, "blindViolationCount");
  const cardTotalCost = parseNonNegativeBigInt(ownField(proofCard, "totalCostMicroUsd"));
  const cardAccepted = ownField(proofCard, "acceptedForMerge");

  if (
    typeof cardSignature !== "string" ||
    !regExpTest(HEX_SHA256_PATTERN, cardSignature) ||
    cardSwarmId !== sagaId ||
    cardMerkleRoot !== merkleRoot ||
    cardLeafCount !== leafCount ||
    cardTotalCost === undefined ||
    cardAccepted !== true
  ) {
    return false;
  }

  const repoIds = Object.keys(receiptsByRepo).sort(codeUnitCompare);
  const proofRepoIds = Object.keys(proofsByRepo).sort(codeUnitCompare);
  if (repoIds.length !== leafCount || proofRepoIds.length !== leafCount) {
    return false;
  }

  const seenLeafIndices = new Set<number>();
  let verifiedCount = 0;
  let abstainCount = 0;
  let keepTryingCount = 0;
  let failedCount = 0;
  let blindViolationCount = 0;
  let totalCostMicroUsd = 0n;

  for (const repoId of repoIds) {
    const receipt = ownField(receiptsByRepo, repoId);
    const proof = ownField(proofsByRepo, repoId);
    if (receipt === undefined || proof === undefined) {
      return false;
    }
    if (receipt.nodeId !== repoId) {
      return false;
    }
    const cost = parseNonNegativeBigInt(receipt.costMicroUsd);
    if (cost === undefined) {
      return false;
    }
    if (proof.leafCount !== leafCount || seenLeafIndices.has(proof.leafIndex)) {
      return false;
    }
    seenLeafIndices.add(proof.leafIndex);

    if (!MerkleProofEnvelope.verifyInclusionProof(receipt, proof, merkleRoot)) {
      return false;
    }

    const blindOk = receipt.authorId !== receipt.verifierId;
    if (!blindOk) {
      blindViolationCount += 1;
      failedCount += 1;
      return false;
    }

    const acceptance = decideSwarmAcceptance(receipt);
    if (!acceptance.accept || !receipt.passed) {
      return false;
    }
    if (acceptance.kind === "verified") verifiedCount += 1;
    else if (acceptance.kind === "abstain-accept") abstainCount += 1;
    else if (acceptance.kind === "keep-trying") keepTryingCount += 1;
    else failedCount += 1;

    totalCostMicroUsd += cost;
  }

  if (seenLeafIndices.size !== leafCount) {
    return false;
  }

  return (
    cardVerifiedCount === verifiedCount &&
    cardAbstainCount === abstainCount &&
    cardKeepTryingCount === keepTryingCount &&
    cardFailedCount === failedCount &&
    cardBlindViolations === blindViolationCount &&
    cardTotalCost === totalCostMicroUsd &&
    blindViolationCount === 0 &&
    failedCount === 0 &&
    keepTryingCount === 0 &&
    verifiedCount + abstainCount === leafCount
  );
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

    // Acquire exclusive in-process locks on canonical real paths to prevent concurrent SAGA races.
    const lockedPaths: string[] = [];
    const seenRealPaths = new Set<string>();
    try {
      for (const participant of participants) {
        const canonicalPath = await realpath(participant.repoPath).catch(() =>
          resolve(participant.repoPath),
        );
        if (seenRealPaths.has(canonicalPath)) {
          throw new Error(`duplicate canonical repository path "${canonicalPath}"`);
        }
        seenRealPaths.add(canonicalPath);
        if (activeRepoSagaLocks.has(canonicalPath)) {
          throw new Error(`repository "${canonicalPath}" is already locked by an active SAGA`);
        }
        activeRepoSagaLocks.add(canonicalPath);
        lockedPaths.push(canonicalPath);
      }

      return await this.executeLocked(sagaId, startMs, participants, waves);
    } finally {
      for (const path of lockedPaths) {
        activeRepoSagaLocks.delete(path);
      }
    }
  }

  private async executeLocked(
    sagaId: string,
    startMs: number,
    participants: readonly CrossRepoParticipant[],
    waves: readonly CrossRepoWave[],
  ): Promise<CrossRepoSagaResult> {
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
    // Track EVERY participant whose prepare() was invoked so failed prepares also roll back.
    const startedOrder: string[] = [];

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

        startedOrder.push(repoId);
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

    // Automatic Reverse-Wave SAGA Rollback for EVERY started repository on any failure.
    const rolledBackRepoIds: string[] = [];
    const rollbackErrors: { readonly repoId: string; readonly error: string }[] = [];

    if (failedRepoId !== undefined) {
      const reason = failureReason ?? `saga aborted due to ${failedRepoId}`;
      const rollbackTargets = [...new Set(startedOrder)].reverse();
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

      const outcome: CrossRepoSagaOutcome =
        rollbackErrors.length > 0 ? "rollback-failed" : "rolled-back";

      return {
        sagaId,
        outcome,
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

async function runGitCommandRaw(repoPath: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-C", repoPath, ...args],
    {
      env: sanitizeGitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    },
  );
  return stdout;
}

/**
 * Execute a git command cleanly inside `repoPath` with hooks disabled, inherited GIT_*
 * overrides stripped, and a bounded timeout. Returns trimmed stdout.
 */
export async function runGitCommand(repoPath: string, args: readonly string[]): Promise<string> {
  const stdout = await runGitCommandRaw(repoPath, args);
  return stdout.trim();
}

function parsePorcelainZPaths(stdout: string): Set<string> {
  const paths = new Set<string>();
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === undefined || entry.length < 4) continue;
    const statusCode = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath.length > 0) {
      paths.add(filePath);
    }
    // Renames/copies emit an extra NUL-separated source path immediately after.
    if (statusCode.includes("R") || statusCode.includes("C")) {
      const origPath = entries[i + 1];
      if (origPath !== undefined && origPath.length > 0) {
        paths.add(origPath);
      }
      i += 1;
    }
  }
  return paths;
}

async function removeTempWorktree(
  repoPath: string,
  worktreePath: string | undefined,
  worktreeRoot: string | undefined,
): Promise<void> {
  if (worktreePath !== undefined) {
    await runGitCommand(worktreePath, ["merge", "--abort"]).catch(() => undefined);
    await runGitCommand(repoPath, ["worktree", "remove", "--force", worktreePath]).catch(
      () => undefined,
    );
  }
  if (worktreeRoot !== undefined) {
    await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  await runGitCommand(repoPath, ["worktree", "prune"]).catch(() => undefined);
}

interface PreparedGitSagaState {
  readonly originalHeadSha: string;
  readonly branchName: string;
  worktreeRoot?: string;
  worktreePath?: string;
  mergeRoot?: string;
  mergePath?: string;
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
 * Create a real Git-backed SAGA participant that prepares changes in an isolated temporary
 * `git worktree` (preserving any uncommitted user edits/untracked files in `repoPath`),
 * merges the exact verified `commitSha` inside a detached temporary merge worktree using
 * compare-and-swap ref updates, and rolls back committed refs via compare-and-swap without
 * ever clobbering concurrent commits or dirty user files.
 */
export function createGitRepoSagaParticipant(
  opts: GitSagaParticipantOptions,
): CrossRepoParticipant {
  const targetBranch = ownField(opts, "targetBranch") ?? "main";
  validateBranchName(targetBranch);
  const targetRef = `refs/heads/${targetBranch}`;
  const stateBySaga = new Map<string, PreparedGitSagaState>();

  return {
    repoId: opts.repoId,
    repoPath: opts.repoPath,
    ...(opts.dependsOn !== undefined ? { dependsOn: opts.dependsOn } : {}),
    ...(opts.contractVersion !== undefined ? { contractVersion: opts.contractVersion } : {}),
    async prepare(ctx): Promise<RepoPrepareOutput> {
      const originalHeadSha = await runGitCommand(opts.repoPath, [
        "rev-parse",
        "--verify",
        `${targetRef}^{commit}`,
      ]);
      const safeRepoSlug = sanitizeRepoSlug(opts.repoId);
      const branchName = `saga/${ctx.sagaId.slice(0, 14)}/${safeRepoSlug}`;
      validateBranchName(branchName);

      const worktreeRoot = await mkdtemp(join(tmpdir(), "omega-saga-wt-"));
      const worktreePath = join(worktreeRoot, "wt");
      try {
        await runGitCommand(opts.repoPath, [
          "worktree",
          "add",
          "-b",
          branchName,
          worktreePath,
          originalHeadSha,
        ]);
      } catch (err) {
        await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }

      // Record worktree state BEFORE calling applyAndVerify so a thrown prepare rolls back cleanly.
      stateBySaga.set(ctx.sagaId, {
        originalHeadSha,
        branchName,
        worktreeRoot,
        worktreePath,
      });

      const applied = await opts.applyAndVerify({
        sagaId: ctx.sagaId,
        repoPath: worktreePath,
        branchName,
        upstreamContractPins: ctx.upstreamContractPins,
      });

      await runGitCommand(worktreePath, ["add", "-A"]);
      await runGitCommand(worktreePath, ["commit", "--allow-empty", "-m", applied.commitMessage]);
      const commitSha = await runGitCommand(worktreePath, ["rev-parse", "HEAD"]);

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
      const state = stateBySaga.get(ctx.sagaId);
      if (state === undefined) {
        throw new Error(`missing prepared SAGA state for repository "${opts.repoId}"`);
      }
      if (!regExpTest(GIT_SHA_PATTERN, ctx.prepared.commitSha)) {
        throw new Error(`invalid prepared commit SHA "${ctx.prepared.commitSha}"`);
      }

      const currentHeadSha = await runGitCommand(opts.repoPath, [
        "rev-parse",
        "--verify",
        `${targetRef}^{commit}`,
      ]);
      if (currentHeadSha !== state.originalHeadSha) {
        throw new Error(
          `target branch "${targetBranch}" moved concurrently ` +
            `(expected ${state.originalHeadSha}, found ${currentHeadSha})`,
        );
      }

      const verifiedCommitSha = await runGitCommand(opts.repoPath, [
        "rev-parse",
        "--verify",
        `${ctx.prepared.commitSha}^{commit}`,
      ]);

      const mergeRoot = await mkdtemp(join(tmpdir(), "omega-saga-merge-"));
      const mergePath = join(mergeRoot, "wt");
      state.mergeRoot = mergeRoot;
      state.mergePath = mergePath;

      let mergedCommitSha: string;
      try {
        await runGitCommand(opts.repoPath, [
          "worktree",
          "add",
          "--detach",
          mergePath,
          state.originalHeadSha,
        ]);
        try {
          await runGitCommand(mergePath, [
            "merge",
            "--no-ff",
            verifiedCommitSha,
            "-m",
            `merge(saga): ${opts.repoId} (${ctx.contractHash.slice(0, 12)})`,
          ]);
        } catch (mergeErr) {
          await runGitCommand(mergePath, ["merge", "--abort"]).catch(() => undefined);
          throw mergeErr;
        }
        mergedCommitSha = await runGitCommand(mergePath, ["rev-parse", "HEAD"]);
      } finally {
        await removeTempWorktree(opts.repoPath, mergePath, mergeRoot);
        delete state.mergePath;
        delete state.mergeRoot;
      }

      const headRef = await runGitCommand(opts.repoPath, ["symbolic-ref", "-q", "HEAD"]).catch(
        () => "",
      );
      const isTargetCheckedOut = headRef === targetRef;

      if (isTargetCheckedOut) {
        const diffRaw = await runGitCommandRaw(opts.repoPath, [
          "diff",
          "--name-only",
          "-z",
          state.originalHeadSha,
          mergedCommitSha,
        ]);
        const changedPaths = diffRaw.split("\0").filter((p) => p.length > 0);
        const porcelainRaw = await runGitCommandRaw(opts.repoPath, [
          "status",
          "--porcelain=v1",
          "-z",
        ]);
        const dirtyPaths = parsePorcelainZPaths(porcelainRaw);
        for (const changedPath of changedPaths) {
          if (dirtyPaths.has(changedPath)) {
            throw new Error(
              `cannot commit ${opts.repoId}: uncommitted changes overlap "${changedPath}"`,
            );
          }
        }
      }

      // Compare-and-swap target branch ref so concurrent commits are never overwritten.
      await runGitCommand(opts.repoPath, [
        "update-ref",
        targetRef,
        mergedCommitSha,
        state.originalHeadSha,
      ]);

      if (isTargetCheckedOut) {
        try {
          await runGitCommand(opts.repoPath, [
            "read-tree",
            "-m",
            "-u",
            state.originalHeadSha,
            mergedCommitSha,
          ]);
        } catch (syncErr) {
          await runGitCommand(opts.repoPath, [
            "update-ref",
            targetRef,
            state.originalHeadSha,
            mergedCommitSha,
          ]).catch(() => undefined);
          throw syncErr;
        }
      }

      await removeTempWorktree(opts.repoPath, state.worktreePath, state.worktreeRoot);
      delete state.worktreePath;
      delete state.worktreeRoot;
      await runGitCommand(opts.repoPath, ["branch", "-D", state.branchName]).catch(() => undefined);

      return { mergedCommitSha, targetBranch };
    },
    async rollback(ctx): Promise<void> {
      const state = stateBySaga.get(ctx.sagaId);
      try {
        // ONLY revert targetBranch if this participant actually committed to it, using CAS.
        if (ctx.committed !== undefined) {
          if (state === undefined) {
            throw new Error(`cannot roll back committed ${opts.repoId}: missing originalHeadSha`);
          }
          const headRef = await runGitCommand(opts.repoPath, ["symbolic-ref", "-q", "HEAD"]).catch(
            () => "",
          );
          await runGitCommand(opts.repoPath, [
            "update-ref",
            targetRef,
            state.originalHeadSha,
            ctx.committed.mergedCommitSha,
          ]);
          if (headRef === targetRef) {
            await runGitCommand(opts.repoPath, [
              "read-tree",
              "-m",
              "-u",
              ctx.committed.mergedCommitSha,
              state.originalHeadSha,
            ]);
          }
        }
      } finally {
        await removeTempWorktree(opts.repoPath, state?.mergePath, state?.mergeRoot);
        await removeTempWorktree(opts.repoPath, state?.worktreePath, state?.worktreeRoot);
        const branchToDelete = state?.branchName ?? ctx.prepared?.branchName;
        if (branchToDelete !== undefined) {
          const exists = await runGitCommand(opts.repoPath, [
            "rev-parse",
            "--verify",
            `refs/heads/${branchToDelete}`,
          ])
            .then(() => true)
            .catch(() => false);
          if (exists) {
            await runGitCommand(opts.repoPath, ["branch", "-D", branchToDelete]).catch(
              () => undefined,
            );
          }
        }
        stateBySaga.delete(ctx.sagaId);
      }
    },
  };
}
