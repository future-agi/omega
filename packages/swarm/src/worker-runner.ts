/**
 * Real Swarm Worker Runner & Worktree Speculative Race Executor (`SwarmWorkerRunner`).
 *
 * Drives a swarm node through its full, zero-mock production lifecycle:
 *   1. Acquire `FileLeaseBroker` file leases + optional `SemanticLeaseGraph` symbol leases.
 *   2. Reserve atomic BigInt micro-USD budget in `HierarchicalBudgetLedger`.
 *   3. Execute real work via either an injected `AgentExecutor` (e.g. `@omega/core` LLM turn)
 *      or a real `LocalWorktreeProvider` / `RemoteNodeProvider` command execution.
 *   4. Stream live stdout/stderr progress onto the scoped `#seq` `ScopedMessageBoard` and
 *      store content-addressed output artifacts in `SwarmDrive`.
 *   5. Run real blind verification (`verifierNodeId !== authorNodeId`) executing `verifyCommand`
 *      directly via bounded non-shell `executeBoundedCommand`.
 *   6. Seal real commit/output SHA-256 digests into both `ProofVerifier` (`ProofPack`) and
 *      `MerkleProofEnvelope` (`MerkleProofCard`), then atomically settle actual spend and
 *      release unused budget headroom back to the parent account.
 *   7. Support real multi-worktree `runSpeculativeWorktreeRace()` with immediate `AbortController`
 *      termination of losing candidates the instant a verified winner passes blind checks.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  LocalWorktreeProvider,
  type ExtendedComputeExecResult,
  type ProviderOutputChunk,
  type RemoteNodeProvider,
  executeBoundedCommand,
} from "./compute/providers.js";
import type { FractalSwarmEngine } from "./fractal-engine.js";
import { ownField } from "./internal/own.js";
import {
  MerkleProofEnvelope,
  type MerkleProofCard,
  type VerifierLeafReceipt,
} from "./inventions/merkle-proof.js";
import type {
  SemanticLeaseGraph,
  SemanticLeaseRecord,
  SemanticLeaseRequest,
} from "./inventions/semantic-lease-graph.js";
import type {
  ComputeAssignment,
  DriveEntry,
  PlacementAffinity,
  ProofPack,
  VerificationCheckReceipt,
} from "./types.js";

/** Command specification executed directly without a shell. */
export interface WorkerCommandSpec {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Context passed to a pluggable `AgentExecutor` (e.g., `@omega/core` LLM turn). */
export interface AgentExecutionContext {
  readonly swarmId: string;
  readonly taskId: string;
  readonly nodeId: string;
  readonly worktreePath: string;
  readonly objective: string;
  readonly signal: AbortSignal;
  readonly emitProgress: (line: string) => void;
}

/** Result returned by a pluggable `AgentExecutor`. */
export interface AgentExecutionOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly summary: string;
  readonly actualCostMicroUsd?: bigint | undefined;
  readonly commitSha?: string | undefined;
  readonly touchedFiles?: readonly string[] | undefined;
  readonly durationMs?: number | undefined;
}

/** Pluggable real agent executor (LLM/tool turn) for `SwarmWorkerRunner`. */
export type AgentExecutor = (ctx: AgentExecutionContext) => Promise<AgentExecutionOutcome>;

/** Input specification for executing one real worker task through `SwarmWorkerRunner`. */
export interface RunWorkerTaskInput {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly verifierNodeId: string;
  readonly scopeNodeId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly objective: string;
  readonly repoPath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly leasePaths?: readonly string[] | undefined;
  readonly semanticLeases?: readonly Omit<SemanticLeaseRequest, "holderNodeId">[] | undefined;
  readonly reserveBudgetMicroUsd: bigint;
  readonly settledCostMicroUsd?: bigint | undefined;
  readonly command?: WorkerCommandSpec | undefined;
  readonly agentExecutor?: AgentExecutor | undefined;
  readonly verifyCommand?: WorkerCommandSpec | undefined;
  readonly placement?: PlacementAffinity | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly keepWorktree?: boolean | undefined;
  readonly signingKey?: string | undefined;
  readonly onOutput?: ((event: ProviderOutputChunk) => void) | undefined;
}

/** Outcome of running one real worker task through `SwarmWorkerRunner`. */
export interface WorkerTaskExecutionResult {
  readonly taskId: string;
  readonly swarmId: string;
  readonly nodeId: string;
  readonly verifierNodeId: string;
  readonly succeeded: boolean;
  readonly aborted: boolean;
  readonly worktreePath?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly execExitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly verifyExitCode?: number | undefined;
  readonly verifyStdout?: string | undefined;
  readonly verifyStderr?: string | undefined;
  readonly artifactEntry?: DriveEntry | undefined;
  readonly proofPack?: ProofPack | undefined;
  readonly merkleRoot?: string | undefined;
  readonly proofCard?: MerkleProofCard | undefined;
  readonly settledCostMicroUsd: bigint;
  readonly refundedMicroUsd: bigint;
  readonly boardSeqs: readonly number[];
  readonly error?: string | undefined;
  readonly durationMs: number;
}

/** One candidate branch competing in a real multi-worktree speculative race. */
export interface SpeculativeWorktreeCandidateSpec {
  readonly candidateId: string;
  readonly nodeId: string;
  readonly model: string;
  readonly strategy: string;
  readonly branchName?: string | undefined;
  readonly command?: WorkerCommandSpec | undefined;
  readonly agentExecutor?: AgentExecutor | undefined;
  readonly estimatedCostMicroUsd?: bigint | undefined;
}

/** Input for `SwarmWorkerRunner.runSpeculativeWorktreeRace`. */
export interface SpeculativeWorktreeRaceInput {
  readonly swarmId: string;
  readonly verifierNodeId: string;
  readonly scopeNodeId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly objective: string;
  readonly repoPath: string;
  readonly verifyCommand: WorkerCommandSpec;
  readonly candidates: readonly SpeculativeWorktreeCandidateSpec[];
  /** Preserve the winning worktree on disk (default `true`; call `releaseWinner()` to remove). */
  readonly keepWinnerWorktree?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly signingKey?: string | undefined;
}

/** Per-candidate receipt returned by `runSpeculativeWorktreeRace`. */
export interface SpeculativeWorktreeCandidateOutcome {
  readonly candidateId: string;
  readonly nodeId: string;
  readonly model: string;
  readonly strategy: string;
  readonly passed: boolean;
  readonly abortedEarly: boolean;
  readonly execExitCode: number;
  readonly verifyExitCode?: number | undefined;
  readonly worktreePath?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly error?: string | undefined;
}

/** Aggregate result of a real multi-worktree speculative race with early loser abort. */
export interface SpeculativeWorktreeRaceResult {
  readonly raceId: string;
  readonly swarmId: string;
  readonly winnerCandidateId?: string | undefined;
  readonly winnerWorktreePath?: string | undefined;
  readonly winnerCommitSha?: string | undefined;
  /** Cleanup callback releasing the preserved winning worktree when caller is done with it. */
  readonly releaseWinner?: (() => Promise<void>) | undefined;
  readonly abortedCandidateIds: readonly string[];
  readonly candidates: readonly SpeculativeWorktreeCandidateOutcome[];
  readonly totalSpentMicroUsd?: bigint | undefined;
  readonly proofPack?: ProofPack | undefined;
  readonly merkleRoot?: string | undefined;
  readonly proofCard?: MerkleProofCard | undefined;
  readonly durationMs: number;
}

/** Construction options for `SwarmWorkerRunner`. */
export interface SwarmWorkerRunnerOptions {
  readonly engine: FractalSwarmEngine;
  readonly semanticLeaseGraph?: SemanticLeaseGraph | undefined;
  readonly localProvider?: LocalWorktreeProvider | undefined;
  readonly remoteProvider?: RemoteNodeProvider | undefined;
  readonly defaultRepoPath?: string | undefined;
  readonly maxBoardProgressLines?: number | undefined;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function clampBoardLine(text: string): string {
  const single = text.replace(/\r?\n/g, " ").trim();
  return single.length > 240 ? `${single.slice(0, 237)}...` : single;
}

function makeDefaultLocalAssignment(
  nodeId: string,
  worktree: "isolated-branch" | "shared-readonly" = "isolated-branch",
): ComputeAssignment {
  return {
    assignmentId: `assign_local-worktree_${randomUUID()}`,
    swarmNodeId: nodeId,
    computeNodeId: "local-worktree-host",
    provider: "local-worktree",
    arch: process.arch === "arm64" ? "arm64" : "amd64",
    os:
      process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux",
    sharing: "shared-pool",
    worktree,
    assignedAtMs: Date.now(),
  };
}

/**
 * Production worker runner that connects `FractalSwarmEngine` (leases, BigInt budget,
 * scoped board, SwarmDrive, blind verifier, Merkle proof cards) to real git worktree /
 * remote `omega-node` / pluggable `AgentExecutor` execution.
 */
export class SwarmWorkerRunner {
  private readonly engine: FractalSwarmEngine;
  private readonly semanticLeaseGraph?: SemanticLeaseGraph | undefined;
  private readonly localProvider: LocalWorktreeProvider;
  private readonly remoteProvider?: RemoteNodeProvider | undefined;
  private readonly defaultRepoPath?: string | undefined;
  private readonly maxBoardProgressLines: number;

  constructor(options: SwarmWorkerRunnerOptions) {
    this.engine = options.engine;
    this.semanticLeaseGraph = ownField(options, "semanticLeaseGraph");
    this.defaultRepoPath = ownField(options, "defaultRepoPath");
    this.localProvider =
      ownField(options, "localProvider") ??
      new LocalWorktreeProvider({
        ...(this.defaultRepoPath !== undefined ? { repoPath: this.defaultRepoPath } : {}),
      });
    this.remoteProvider = ownField(options, "remoteProvider");
    this.maxBoardProgressLines = Math.max(1, ownField(options, "maxBoardProgressLines") ?? 12);
  }

  /**
   * Execute a single real worker task end-to-end with leases, BigInt budget accounting,
   * live board streaming, SwarmDrive artifact storage, blind verification, and Merkle sealing.
   */
  async runTask(input: RunWorkerTaskInput): Promise<WorkerTaskExecutionResult> {
    const started = performance.now();
    const taskId = ownField(input, "taskId") ?? `task_${randomUUID()}`;
    const scopeNodeId = ownField(input, "scopeNodeId") ?? input.nodeId;
    const boardSeqs: number[] = [];

    if (input.nodeId === input.verifierNodeId) {
      throw new Error(
        `Blind verifier violation: worker (${input.nodeId}) cannot equal verifierNodeId`,
      );
    }
    if (input.reserveBudgetMicroUsd < 0n) {
      throw new RangeError("reserveBudgetMicroUsd must be non-negative");
    }
    const swarmRecord = this.engine.getSwarm(input.swarmId);
    if (swarmRecord !== undefined && swarmRecord.state === "halted") {
      throw new Error(`Cannot execute worker task on halted swarm ${input.swarmId}`);
    }

    const postBoard = (
      authorNodeId: string,
      text: string,
      badges?: readonly ("[done]" | "[VERIFIED PASS]" | "[blocked]" | "[handover]")[],
    ): void => {
      const msg = this.engine.board.post({
        swarmId: input.swarmId,
        scopeNodeId,
        authorNodeId,
        text,
        ...(badges !== undefined ? { badges } : {}),
      });
      boardSeqs.push(msg.seq);
    };

    // 1. Acquire exclusive file leases + optional semantic symbol leases.
    const acquiredFileLeaseIds: string[] = [];
    const acquiredSemanticLeases: SemanticLeaseRecord[] = [];
    const releaseLeases = (): void => {
      for (const id of acquiredFileLeaseIds) {
        this.engine.leases.release(id);
      }
      if (this.semanticLeaseGraph !== undefined) {
        for (const rec of acquiredSemanticLeases) {
          this.semanticLeaseGraph.releaseSymbolLease(rec.leaseId);
        }
      }
    };

    const leasePaths = ownField(input, "leasePaths") ?? [];
    for (const pathPattern of leasePaths) {
      const outcome = this.engine.leases.acquire({
        swarmId: input.swarmId,
        holderNodeId: input.nodeId,
        pathPattern,
        mode: "exclusive",
      });
      if (!outcome.acquired || outcome.lease === undefined) {
        releaseLeases();
        const reason = outcome.conflicts[0]?.reason ?? `file lease conflict on ${pathPattern}`;
        postBoard(input.nodeId, `[blocked] lease acquisition failed: ${reason}`, ["[blocked]"]);
        return {
          taskId,
          swarmId: input.swarmId,
          nodeId: input.nodeId,
          verifierNodeId: input.verifierNodeId,
          succeeded: false,
          aborted: false,
          execExitCode: 1,
          stdout: "",
          stderr: reason,
          settledCostMicroUsd: 0n,
          refundedMicroUsd: 0n,
          boardSeqs,
          error: reason,
          durationMs: Number((performance.now() - started).toFixed(3)),
        };
      }
      acquiredFileLeaseIds.push(outcome.lease.leaseId);
    }

    const semanticReqs = ownField(input, "semanticLeases") ?? [];
    if (this.semanticLeaseGraph !== undefined) {
      for (const req of semanticReqs) {
        const outcome = this.semanticLeaseGraph.acquireSymbolLease({
          ...req,
          holderNodeId: input.nodeId,
        });
        if (!outcome.granted || outcome.lease === undefined) {
          releaseLeases();
          const reason =
            outcome.conflicts[0]?.reason ??
            `semantic lease conflict on ${req.filePath}#${req.symbolName}`;
          postBoard(input.nodeId, `[blocked] ${reason}`, ["[blocked]"]);
          return {
            taskId,
            swarmId: input.swarmId,
            nodeId: input.nodeId,
            verifierNodeId: input.verifierNodeId,
            succeeded: false,
            aborted: false,
            execExitCode: 1,
            stdout: "",
            stderr: reason,
            settledCostMicroUsd: 0n,
            refundedMicroUsd: 0n,
            boardSeqs,
            error: reason,
            durationMs: Number((performance.now() - started).toFixed(3)),
          };
        }
        acquiredSemanticLeases.push(outcome.lease);
      }
    }

    // 2. Atomically reserve micro-USD budget ceiling.
    const reservation = this.engine.budget.tryReserve(input.nodeId, input.reserveBudgetMicroUsd);
    if (reservation === null) {
      releaseLeases();
      const reason = `budget reservation denied for ${input.nodeId}`;
      postBoard(input.nodeId, `[blocked] ${reason}`, ["[blocked]"]);
      return {
        taskId,
        swarmId: input.swarmId,
        nodeId: input.nodeId,
        verifierNodeId: input.verifierNodeId,
        succeeded: false,
        aborted: false,
        execExitCode: 1,
        stdout: "",
        stderr: reason,
        settledCostMicroUsd: 0n,
        refundedMicroUsd: 0n,
        boardSeqs,
        error: reason,
        durationMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const repoPath = ownField(input, "repoPath") ?? this.defaultRepoPath;
    const branchName = ownField(input, "branchName");
    const externalSignal = ownField(input, "signal");
    const keepWorktree = ownField(input, "keepWorktree") === true;
    const onOutput = ownField(input, "onOutput");
    const placement = ownField(input, "placement");

    const taskController = new AbortController();
    const onExternalAbort = (): void => taskController.abort("external abort");
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) taskController.abort("external abort");
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const unregisterHalt = this.engine.registerAbortController(input.swarmId, taskController);
    const signal = taskController.signal;

    let fabricAssignment: ComputeAssignment | undefined;
    let localAssignment: ComputeAssignment | undefined;
    let worktreePath: string | undefined;
    let settledBudget = false;
    let settledCostMicroUsd = 0n;
    let refundedMicroUsd = 0n;
    let progressLinesPosted = 0;

    const emitProgress = (line: string): void => {
      const clean = clampBoardLine(line);
      if (clean.length === 0 || progressLinesPosted >= this.maxBoardProgressLines) return;
      progressLinesPosted += 1;
      postBoard(input.nodeId, `[progress:${taskId}] ${clean}`);
    };

    const forwardChunk = (ev: ProviderOutputChunk): void => {
      if (onOutput !== undefined) onOutput(ev);
      for (const line of ev.chunk.split(/\r?\n/)) {
        if (line.trim().length > 0) emitProgress(`${ev.stream}: ${line}`);
      }
    };

    try {
      this.engine.updateNodeStatus(input.swarmId, input.nodeId, "running");
      postBoard(input.nodeId, `Starting ${taskId}: ${input.objective}`);

      // 3. Dispatch real execution (AgentExecutor, RemoteNodeProvider, or LocalWorktreeProvider).
      let execExitCode = 0;
      let stdout = "";
      let stderr = "";
      let aborted = false;
      let commitSha: string | undefined;
      let execDurationMs = 0;
      let actualCost = ownField(input, "settledCostMicroUsd") ?? input.reserveBudgetMicroUsd;

      const agentExecutor = ownField(input, "agentExecutor");
      const commandSpec = ownField(input, "command");
      const preferRemote =
        placement?.preferredProviders?.includes("remote-node") === true &&
        this.remoteProvider !== undefined;

      if (agentExecutor !== undefined) {
        localAssignment = makeDefaultLocalAssignment(input.nodeId, placement?.worktree);
        worktreePath = await this.localProvider.ensureWorkspace(localAssignment, {
          repoPath,
          branchName,
        });
        const t0 = performance.now();
        const controller = new AbortController();
        const onAbort = (): void => controller.abort();
        if (signal !== undefined) {
          if (signal.aborted) controller.abort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
          const outcome = await agentExecutor({
            swarmId: input.swarmId,
            taskId,
            nodeId: input.nodeId,
            worktreePath,
            objective: input.objective,
            signal: controller.signal,
            emitProgress,
          });
          execExitCode = outcome.exitCode;
          stdout = outcome.stdout;
          stderr = outcome.stderr;
          aborted = controller.signal.aborted;
          commitSha = ownField(outcome, "commitSha");
          execDurationMs =
            ownField(outcome, "durationMs") ?? Number((performance.now() - t0).toFixed(3));
          const reportedCost = ownField(outcome, "actualCostMicroUsd");
          if (reportedCost !== undefined) actualCost = reportedCost;
        } finally {
          if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        }
      } else if (commandSpec !== undefined) {
        if (preferRemote && this.remoteProvider !== undefined) {
          fabricAssignment = await this.engine.compute.schedule(input.nodeId, placement ?? {});
          this.engine.assignCompute(
            input.swarmId,
            input.nodeId,
            fabricAssignment.provider,
            fabricAssignment.computeNodeId,
          );
          const remoteRes = await this.remoteProvider.execute(fabricAssignment, {
            assignmentId: fabricAssignment.assignmentId,
            command: commandSpec.command,
            args: ownField(commandSpec, "args"),
            cwd: ownField(commandSpec, "cwd"),
            timeoutMs: ownField(commandSpec, "timeoutMs"),
            signal,
            onOutput: forwardChunk,
          });
          execExitCode = remoteRes.exitCode;
          stdout = remoteRes.stdout;
          stderr = remoteRes.stderr;
          aborted = remoteRes.aborted === true;
          execDurationMs = remoteRes.durationMs;
          worktreePath = ownField(commandSpec, "cwd");
        } else {
          localAssignment = makeDefaultLocalAssignment(input.nodeId, placement?.worktree);
          const localRes: ExtendedComputeExecResult = await this.localProvider.execute(
            localAssignment,
            {
              assignmentId: localAssignment.assignmentId,
              command: commandSpec.command,
              args: ownField(commandSpec, "args"),
              cwd: ownField(commandSpec, "cwd"),
              env: ownField(commandSpec, "env"),
              timeoutMs: ownField(commandSpec, "timeoutMs"),
              signal,
              repoPath,
              branchName,
              onOutput: forwardChunk,
              dryRun: false,
            },
          );
          execExitCode = localRes.exitCode;
          stdout = localRes.stdout;
          stderr = localRes.stderr;
          aborted = localRes.aborted === true;
          worktreePath = localRes.worktreePath;
          commitSha = localRes.commitSha;
          execDurationMs = localRes.durationMs;
        }
      } else {
        throw new Error("RunWorkerTaskInput requires either command or agentExecutor");
      }

      // 4. Write real execution output artifact to SwarmDrive.
      const drive = this.engine.getDrive(input.swarmId);
      const artifactPayload = JSON.stringify(
        {
          taskId,
          nodeId: input.nodeId,
          exitCode: execExitCode,
          commitSha: commitSha ?? null,
          worktreePath: worktreePath ?? null,
          stdout,
          stderr,
        },
        null,
        2,
      );
      const artifactEntry = drive.putArtifact(artifactPayload, input.nodeId, "application/json");

      // 5. Run real blind verification command (verifierNodeId !== nodeId).
      const verifyCommand = ownField(input, "verifyCommand");
      let verifyExitCode: number | undefined;
      let verifyStdout: string | undefined;
      let verifyStderr: string | undefined;
      const checks: VerificationCheckReceipt[] = [
        {
          checkName: "worker-execution",
          command: commandSpec !== undefined ? commandSpec.command : "agent-executor",
          passed: execExitCode === 0 && !aborted,
          // Never treat a worker's own exit code as strong blind verification!
          strong: false,
          durationMs: execDurationMs,
          summary: `exit=${execExitCode} sha256=${artifactEntry.sha256.slice(0, 12)}`,
        },
      ];

      if (verifyCommand !== undefined && execExitCode === 0 && !aborted) {
        const verifyCwd = ownField(verifyCommand, "cwd") ?? worktreePath;
        const verifyRun = await executeBoundedCommand({
          command: verifyCommand.command,
          args: ownField(verifyCommand, "args"),
          cwd: verifyCwd,
          env: ownField(verifyCommand, "env"),
          timeoutMs: ownField(verifyCommand, "timeoutMs"),
          signal,
        });
        verifyExitCode = verifyRun.exitCode;
        verifyStdout = verifyRun.stdout;
        verifyStderr = verifyRun.stderr;
        checks.push({
          checkName: "blind-verifier-command",
          command: [verifyCommand.command, ...(ownField(verifyCommand, "args") ?? [])].join(" "),
          passed: verifyRun.exitCode === 0 && !verifyRun.aborted,
          strong: true,
          durationMs: verifyRun.durationMs,
          summary: `blind verify exit=${verifyRun.exitCode}`,
        });
      } else if (verifyCommand !== undefined) {
        checks.push({
          checkName: "blind-verifier-command",
          command: verifyCommand.command,
          passed: false,
          strong: true,
          durationMs: 0,
          summary: "skipped because worker execution failed or aborted",
        });
      }

      // 6. Seal tamper-evident ProofPack + MerkleProofEnvelope + ProofCard.
      const exitLabel = String(verifyExitCode ?? execExitCode);
      const testDigest = sha256Text(
        `${verifyStdout ?? stdout}\n---\n${verifyStderr ?? stderr}\nexit=${exitLabel}`,
      );
      const diffDigest = sha256Text(`${commitSha ?? "no-commit"}:${artifactEntry.sha256}`);
      const signingKey = ownField(input, "signingKey");

      const proofPack = this.engine.verifier.sealProofPack({
        swarmId: input.swarmId,
        taskId,
        writerNodeId: input.nodeId,
        verifierNodeId: input.verifierNodeId,
        artifactHashes: {
          [artifactEntry.path]: artifactEntry.sha256,
          ...(commitSha !== undefined ? { gitHead: commitSha } : {}),
        },
        checks,
        strongChecksExpected: true,
        ...(signingKey !== undefined ? { signingSecret: signingKey } : {}),
      });
      drive.writeProofPack(proofPack);

      // Enforce strict BigInt settlement without silently clamping overspend.
      if (actualCost < 0n) {
        throw new RangeError("actualCostMicroUsd must be non-negative");
      }
      if (!aborted && actualCost > reservation.amountMicroUsd) {
        this.engine.budget.settle(reservation.reservationId, reservation.amountMicroUsd);
        settledCostMicroUsd = reservation.amountMicroUsd;
        settledBudget = true;
        const over = actualCost.toString();
        const cap = reservation.amountMicroUsd.toString();
        throw new Error(`Worker spend ${over} micro-USD exceeded reserved cap ${cap}`);
      }
      if (aborted) {
        this.engine.budget.cancelReservation(reservation.reservationId);
        settledCostMicroUsd = 0n;
      } else {
        this.engine.budget.settle(reservation.reservationId, actualCost);
        settledCostMicroUsd = actualCost;
      }
      settledBudget = true;
      refundedMicroUsd = this.engine.budget.releaseUnused(input.nodeId);

      const leafReceipt: VerifierLeafReceipt = {
        receiptId: proofPack.proofId,
        nodeId: input.nodeId,
        authorId: input.nodeId,
        verifierId: input.verifierNodeId,
        passed: proofPack.acceptance.accept,
        strongVerified: proofPack.acceptance.kind === "verified",
        strongChecksExpected: true,
        diffDigest,
        testDigest,
        costMicroUsd: settledCostMicroUsd,
        summary: `${taskId}: ${proofPack.acceptance.kind}`,
      };
      const envelope = MerkleProofEnvelope.build(input.swarmId, [leafReceipt]);
      const proofCard = envelope.sealProofCard(
        signingKey !== undefined ? { signingKey } : undefined,
      );

      const succeeded = proofPack.acceptance.accept && proofCard.acceptedForMerge;
      this.engine.recordNodeProof(input.swarmId, input.nodeId, succeeded);
      this.engine.recordNodeDigest(
        input.swarmId,
        input.nodeId,
        `${succeeded ? "VERIFIED" : "FAILED"} ${taskId} root=${envelope.merkleRoot.slice(0, 12)}`,
      );
      const currentSwarm = this.engine.getSwarm(input.swarmId);
      if (currentSwarm?.state !== "halted") {
        this.engine.updateNodeStatus(
          input.swarmId,
          input.nodeId,
          succeeded ? "completed" : "failed",
        );
      }
      if (verifyCommand !== undefined) {
        const shortRoot = envelope.merkleRoot.slice(0, 12);
        postBoard(
          input.verifierNodeId,
          succeeded
            ? `@${input.nodeId} [VERIFIED PASS] ${taskId} merkle=${shortRoot}`
            : `@${input.nodeId} [blocked] verification failed for ${taskId}`,
          [succeeded ? "[VERIFIED PASS]" : "[blocked]"],
        );
      } else {
        postBoard(
          input.nodeId,
          `[blocked] ${taskId} finished without an independent verifier (keep-trying)`,
          ["[blocked]"],
        );
      }

      return {
        taskId,
        swarmId: input.swarmId,
        nodeId: input.nodeId,
        verifierNodeId: input.verifierNodeId,
        succeeded,
        aborted,
        ...(worktreePath !== undefined ? { worktreePath } : {}),
        ...(commitSha !== undefined ? { commitSha } : {}),
        execExitCode,
        stdout,
        stderr,
        ...(verifyExitCode !== undefined ? { verifyExitCode } : {}),
        ...(verifyStdout !== undefined ? { verifyStdout } : {}),
        ...(verifyStderr !== undefined ? { verifyStderr } : {}),
        artifactEntry,
        proofPack,
        merkleRoot: envelope.merkleRoot,
        proofCard,
        settledCostMicroUsd,
        refundedMicroUsd,
        boardSeqs,
        durationMs: Number((performance.now() - started).toFixed(3)),
      };
    } catch (err) {
      if (!settledBudget) {
        this.engine.budget.cancelReservation(reservation.reservationId);
        refundedMicroUsd = this.engine.budget.releaseUnused(input.nodeId);
      }
      if (this.engine.getSwarm(input.swarmId)?.state !== "halted") {
        this.engine.updateNodeStatus(input.swarmId, input.nodeId, "failed");
      }
      const message = err instanceof Error ? err.message : String(err);
      postBoard(input.nodeId, `[blocked] ${taskId} crashed: ${message}`, ["[blocked]"]);
      return {
        taskId,
        swarmId: input.swarmId,
        nodeId: input.nodeId,
        verifierNodeId: input.verifierNodeId,
        succeeded: false,
        aborted: signal.aborted,
        ...(worktreePath !== undefined ? { worktreePath } : {}),
        execExitCode: 1,
        stdout: "",
        stderr: message,
        settledCostMicroUsd,
        refundedMicroUsd,
        boardSeqs,
        error: message,
        durationMs: Number((performance.now() - started).toFixed(3)),
      };
    } finally {
      unregisterHalt();
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      releaseLeases();
      if (fabricAssignment !== undefined) {
        await this.engine.compute.release(fabricAssignment.assignmentId);
      }
      if (localAssignment !== undefined && !keepWorktree) {
        await this.localProvider.release(localAssignment);
      }
    }
  }

  /**
   * Race 2+ real candidate worktrees concurrently against a real blind verification command,
   * aborting all losing candidates via `AbortController` (`SIGTERM -> SIGKILL`) the instant
   * the first candidate passes blind verification!
   */
  async runSpeculativeWorktreeRace(
    input: SpeculativeWorktreeRaceInput,
  ): Promise<SpeculativeWorktreeRaceResult> {
    const started = performance.now();
    const raceId = `race_${randomUUID()}`;
    const taskId = ownField(input, "taskId") ?? raceId;
    const swarmRec = this.engine.getSwarm(input.swarmId);
    if (swarmRec !== undefined && swarmRec.state === "halted") {
      throw new Error(`Cannot run speculative race on halted swarm ${input.swarmId}`);
    }
    const scopeNodeId = ownField(input, "scopeNodeId") ?? swarmRec?.rootNodeId ?? input.swarmId;
    const explicitKeep = ownField(input, "keepWinnerWorktree");
    const keepWinnerWorktree = explicitKeep !== undefined ? explicitKeep : true;
    const externalSignal = ownField(input, "signal");
    const signingKey = ownField(input, "signingKey");

    if (input.candidates.length === 0) {
      throw new Error("runSpeculativeWorktreeRace requires at least one candidate");
    }
    const seenCandidateIds = new Set<string>();
    for (const candidate of input.candidates) {
      if (seenCandidateIds.has(candidate.candidateId)) {
        throw new Error(`Duplicate speculative candidateId: ${candidate.candidateId}`);
      }
      seenCandidateIds.add(candidate.candidateId);
      if (candidate.nodeId === input.verifierNodeId) {
        throw new Error(
          `Blind verifier violation: candidate ${candidate.nodeId} cannot equal verifierNodeId`,
        );
      }
      const estCost = ownField(candidate, "estimatedCostMicroUsd") ?? 25_000n;
      if (estCost < 0n) {
        throw new RangeError(`Negative estimatedCostMicroUsd for ${candidate.candidateId}`);
      }
    }

    const controllers = new Map<string, AbortController>();
    const assignments = new Map<string, ComputeAssignment>();
    const reservations = new Map<
      string,
      { readonly reservationId: string; readonly cost: bigint }
    >();
    const abortedIds = new Set<string>();
    const outcomes = new Map<string, SpeculativeWorktreeCandidateOutcome>();
    let winnerId: string | undefined;
    let winnerWorktreePath: string | undefined;
    let winnerCommitSha: string | undefined;
    let winnerVerifyStdout = "";
    let winnerVerifyStderr = "";
    let winnerCostMicroUsd = 0n;
    let totalSpentMicroUsd = 0n;

    const raceController = new AbortController();
    const onExternalAbort = (): void => {
      raceController.abort("external abort");
      for (const [cid, ctrl] of controllers.entries()) {
        if (!ctrl.signal.aborted) {
          abortedIds.add(cid);
          ctrl.abort("race aborted");
        }
      }
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const unregisterHalt = this.engine.registerAbortController(input.swarmId, raceController);
    raceController.signal.addEventListener(
      "abort",
      () => {
        for (const [cid, ctrl] of controllers.entries()) {
          if (!ctrl.signal.aborted) {
            abortedIds.add(cid);
            ctrl.abort("swarm halted");
          }
        }
      },
      { once: true },
    );

    for (const candidate of input.candidates) {
      const ctrl = new AbortController();
      if (raceController.signal.aborted) ctrl.abort("race aborted");
      controllers.set(candidate.candidateId, ctrl);

      // Atomically reserve candidate budget when an account exists on candidate.nodeId or root.
      const estCost = ownField(candidate, "estimatedCostMicroUsd") ?? 25_000n;
      const hasRootAcct =
        swarmRec !== undefined && this.engine.budget.getAccount(swarmRec.rootNodeId) !== undefined;
      const budgetTarget =
        this.engine.budget.getAccount(candidate.nodeId) !== undefined
          ? candidate.nodeId
          : hasRootAcct && swarmRec !== undefined
            ? swarmRec.rootNodeId
            : undefined;
      if (budgetTarget !== undefined && estCost > 0n) {
        const ticket = this.engine.budget.tryReserve(budgetTarget, estCost);
        if (ticket === null) {
          // Cancel any earlier candidate reservations before failing closed.
          for (const prev of reservations.values()) {
            this.engine.budget.cancelReservation(prev.reservationId);
          }
          unregisterHalt();
          if (externalSignal !== undefined) {
            externalSignal.removeEventListener("abort", onExternalAbort);
          }
          const need = estCost.toString();
          throw new Error(
            `Budget reservation denied for candidate ${candidate.candidateId} (${need} uUSD)`,
          );
        }
        reservations.set(candidate.candidateId, {
          reservationId: ticket.reservationId,
          cost: estCost,
        });
      }
    }

    const abortLosers = (winningCandidateId: string): void => {
      for (const [cid, controller] of controllers.entries()) {
        if (cid === winningCandidateId) continue;
        if (!controller.signal.aborted) {
          abortedIds.add(cid);
          controller.abort(`winner ${winningCandidateId} verified`);
        }
      }
    };

    try {
      await Promise.all(
        input.candidates.map(async (candidate) => {
          const cStart = performance.now();
          const controller = controllers.get(candidate.candidateId);
          if (controller === undefined) return;
          const assignment = makeDefaultLocalAssignment(candidate.nodeId, "isolated-branch");
          assignments.set(candidate.candidateId, assignment);

          try {
            const wtPath = await this.localProvider.ensureWorkspace(assignment, {
              repoPath: input.repoPath,
              branchName:
                ownField(candidate, "branchName") ??
                `race/${candidate.candidateId}-${randomUUID().slice(0, 6)}`,
            });

            if (controller.signal.aborted) {
              outcomes.set(candidate.candidateId, {
                candidateId: candidate.candidateId,
                nodeId: candidate.nodeId,
                model: candidate.model,
                strategy: candidate.strategy,
                passed: false,
                abortedEarly: true,
                execExitCode: 130,
                worktreePath: wtPath,
                stdout: "",
                stderr: "aborted before execution",
                durationMs: Number((performance.now() - cStart).toFixed(3)),
              });
              return;
            }

            let execExitCode = 0;
            let stdout = "";
            let stderr = "";
            let commitSha: string | undefined;
            let aborted = false;

            const executor = ownField(candidate, "agentExecutor");
            const cmd = ownField(candidate, "command");
            if (executor !== undefined) {
              const out = await executor({
                swarmId: input.swarmId,
                taskId,
                nodeId: candidate.nodeId,
                worktreePath: wtPath,
                objective: input.objective,
                signal: controller.signal,
                emitProgress: () => {},
              });
              execExitCode = out.exitCode;
              stdout = out.stdout;
              stderr = out.stderr;
              commitSha = ownField(out, "commitSha");
              aborted = controller.signal.aborted;
            } else if (cmd !== undefined) {
              const res = await this.localProvider.execute(assignment, {
                assignmentId: assignment.assignmentId,
                command: cmd.command,
                args: ownField(cmd, "args"),
                cwd: wtPath,
                env: ownField(cmd, "env"),
                timeoutMs: ownField(cmd, "timeoutMs"),
                signal: controller.signal,
                dryRun: false,
              });
              execExitCode = res.exitCode;
              stdout = res.stdout;
              stderr = res.stderr;
              commitSha = res.commitSha;
              aborted = res.aborted === true || controller.signal.aborted;
            } else {
              throw new Error(`Candidate ${candidate.candidateId} needs command or agentExecutor`);
            }

            if (aborted || execExitCode !== 0 || winnerId !== undefined) {
              outcomes.set(candidate.candidateId, {
                candidateId: candidate.candidateId,
                nodeId: candidate.nodeId,
                model: candidate.model,
                strategy: candidate.strategy,
                passed: false,
                abortedEarly: aborted || winnerId !== undefined,
                execExitCode,
                worktreePath: wtPath,
                ...(commitSha !== undefined ? { commitSha } : {}),
                stdout,
                stderr,
                durationMs: Number((performance.now() - cStart).toFixed(3)),
              });
              return;
            }

            // Run real blind verification inside this candidate's isolated worktree.
            const verify = await executeBoundedCommand({
              command: input.verifyCommand.command,
              args: ownField(input.verifyCommand, "args"),
              cwd: wtPath,
              env: ownField(input.verifyCommand, "env"),
              timeoutMs: ownField(input.verifyCommand, "timeoutMs"),
              signal: controller.signal,
            });
            const passed = verify.exitCode === 0 && !verify.aborted && !controller.signal.aborted;
            if (passed && winnerId === undefined) {
              winnerId = candidate.candidateId;
              winnerWorktreePath = wtPath;
              winnerCommitSha = commitSha;
              winnerVerifyStdout = verify.stdout;
              winnerVerifyStderr = verify.stderr;
              winnerCostMicroUsd = ownField(candidate, "estimatedCostMicroUsd") ?? 25_000n;
              abortLosers(candidate.candidateId);
            }

            const lostRace = winnerId !== undefined && winnerId !== candidate.candidateId;
            outcomes.set(candidate.candidateId, {
              candidateId: candidate.candidateId,
              nodeId: candidate.nodeId,
              model: candidate.model,
              strategy: candidate.strategy,
              passed,
              abortedEarly: verify.aborted || lostRace,
              execExitCode,
              verifyExitCode: verify.exitCode,
              worktreePath: wtPath,
              ...(commitSha !== undefined ? { commitSha } : {}),
              stdout,
              stderr,
              durationMs: Number((performance.now() - cStart).toFixed(3)),
            });
          } catch (err) {
            outcomes.set(candidate.candidateId, {
              candidateId: candidate.candidateId,
              nodeId: candidate.nodeId,
              model: candidate.model,
              strategy: candidate.strategy,
              passed: false,
              abortedEarly: controller.signal.aborted,
              execExitCode: controller.signal.aborted ? 130 : 1,
              stdout: "",
              stderr: err instanceof Error ? err.message : String(err),
              error: err instanceof Error ? err.message : String(err),
              durationMs: Number((performance.now() - cStart).toFixed(3)),
            });
          }
        }),
      );

      const orderedOutcomes = input.candidates
        .map((c) => outcomes.get(c.candidateId))
        .filter((o): o is SpeculativeWorktreeCandidateOutcome => o !== undefined);

      // Settle reserved race budget atomically (winner/executed settled, early-aborted refunded).
      for (const [cid, ticket] of reservations.entries()) {
        const outcome = outcomes.get(cid);
        if (outcome === undefined || outcome.abortedEarly) {
          this.engine.budget.cancelReservation(ticket.reservationId);
        } else {
          this.engine.budget.settle(ticket.reservationId, ticket.cost);
          totalSpentMicroUsd += ticket.cost;
        }
      }
      reservations.clear();

      let proofPack: ProofPack | undefined;
      let merkleRoot: string | undefined;
      let proofCard: MerkleProofCard | undefined;

      if (winnerId !== undefined) {
        const winnerSpec = input.candidates.find((c) => c.candidateId === winnerId);
        const winnerOut = outcomes.get(winnerId);
        if (winnerSpec !== undefined && winnerOut !== undefined) {
          const digest = sha256Text(
            `${winnerCommitSha ?? "no-commit"}:${winnerOut.stdout}:${winnerVerifyStdout}`,
          );
          proofPack = this.engine.verifier.sealProofPack({
            swarmId: input.swarmId,
            taskId,
            writerNodeId: winnerSpec.nodeId,
            verifierNodeId: input.verifierNodeId,
            artifactHashes: {
              winnerCandidate: digest,
              ...(winnerCommitSha !== undefined ? { gitHead: winnerCommitSha } : {}),
            },
            checks: [
              {
                checkName: "speculative-worktree-blind-verify",
                command: input.verifyCommand.command,
                passed: true,
                strong: true,
                durationMs: winnerOut.durationMs,
                summary: `winner=${winnerId} abortedLosers=${abortedIds.size}`,
              },
            ],
            strongChecksExpected: true,
            ...(signingKey !== undefined ? { signingSecret: signingKey } : {}),
          });
          const envelope = MerkleProofEnvelope.build(input.swarmId, [
            {
              receiptId: proofPack.proofId,
              nodeId: winnerSpec.nodeId,
              authorId: winnerSpec.nodeId,
              verifierId: input.verifierNodeId,
              passed: true,
              strongVerified: true,
              strongChecksExpected: true,
              diffDigest: digest,
              testDigest: sha256Text(`${winnerVerifyStdout}\n${winnerVerifyStderr}`),
              costMicroUsd: winnerCostMicroUsd,
              summary: `speculative winner ${winnerId}`,
            },
          ]);
          merkleRoot = envelope.merkleRoot;
          proofCard = envelope.sealProofCard(signingKey !== undefined ? { signingKey } : undefined);
          const abortedCount = abortedIds.size;
          const summary = `@${winnerSpec.nodeId} [VERIFIED PASS] ${winnerId} (-${abortedCount})`;
          this.engine.board.post({
            swarmId: input.swarmId,
            scopeNodeId,
            authorNodeId: input.verifierNodeId,
            text: summary,
            badges: ["[VERIFIED PASS]"],
          });
        }
      }

      const winnerAssignment = winnerId !== undefined ? assignments.get(winnerId) : undefined;
      const releaseWinner =
        keepWinnerWorktree && winnerAssignment !== undefined
          ? async (): Promise<void> => {
              await this.localProvider.release(winnerAssignment);
            }
          : undefined;

      return {
        raceId,
        swarmId: input.swarmId,
        ...(winnerId !== undefined ? { winnerCandidateId: winnerId } : {}),
        ...(keepWinnerWorktree && winnerWorktreePath !== undefined ? { winnerWorktreePath } : {}),
        ...(winnerCommitSha !== undefined ? { winnerCommitSha } : {}),
        ...(releaseWinner !== undefined ? { releaseWinner } : {}),
        abortedCandidateIds: [...abortedIds].sort(),
        candidates: orderedOutcomes,
        totalSpentMicroUsd,
        ...(proofPack !== undefined ? { proofPack } : {}),
        ...(merkleRoot !== undefined ? { merkleRoot } : {}),
        ...(proofCard !== undefined ? { proofCard } : {}),
        durationMs: Number((performance.now() - started).toFixed(3)),
      };
    } finally {
      unregisterHalt();
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      for (const ticket of reservations.values()) {
        this.engine.budget.cancelReservation(ticket.reservationId);
      }
      reservations.clear();
      for (const [cid, assignment] of assignments.entries()) {
        if (keepWinnerWorktree && cid === winnerId) continue;
        await this.localProvider.release(assignment);
      }
    }
  }
}
