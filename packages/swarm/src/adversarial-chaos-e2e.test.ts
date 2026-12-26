import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface Proof9AResult {
  readonly passed: boolean;
  readonly killedNodeId: string;
  readonly failoverNodeId: string;
  readonly killSignal: string | null;
  readonly inFlightAbortedOnCrash: boolean;
  readonly deadNodeDetected: boolean;
  readonly revokedLeases: number;
  readonly refundedMicroUsd: string;
  readonly totalSpentMicroUsd: string;
  readonly overshootMicroUsd: string;
  readonly ledgerInvariantHolds: boolean;
  readonly outputSha256Verified: boolean;
  readonly lostTasks: number;
  readonly durationMs: number;
}

interface Proof9BResult {
  readonly passed: boolean;
  readonly unauthHttpStatus: number;
  readonly concurrentClients: number;
  readonly distinctHttpSessions: boolean;
  readonly sessionIsolated: boolean;
  readonly stateConverged: boolean;
  readonly toolsInvokedPerClient: number;
  readonly durationMs: number;
}

interface Proof9CResult {
  readonly passed: boolean;
  readonly attacksAttempted: number;
  readonly attacksBlocked: number;
  readonly detectionPct: number;
  readonly forgedHmacBlocked: boolean;
  readonly expiredReplayBlocked: boolean;
  readonly childEscalationBlocked: boolean;
  readonly oneByteTamperBlocked: boolean;
  readonly corruptedSiblingBlocked: boolean;
  readonly medianInclusionCheckUs: number;
  readonly durationMs: number;
}

interface Proof9DResult {
  readonly passed: boolean;
  readonly worktreesSpawned: number;
  readonly preWriteConflictBlocked: boolean;
  readonly contractBroadcasts: number;
  readonly mergeWaves: number;
  readonly regressionDetected: boolean;
  readonly autofixFinalState: string;
  readonly autofixRounds: number;
  readonly finalMainSha: string;
  readonly merkleRoot: string;
  readonly merkleLeaves: number;
  readonly durationMs: number;
}

interface Proof9EResult {
  readonly passed: boolean;
  readonly wavesExecuted: number;
  readonly wavesPassed: number;
  readonly nodeCount: number;
  readonly totalOperations: number;
  readonly deniedOverBudgetAttempts: number;
  readonly overshootMicroUsd: string;
  readonly totalSpentMicroUsd: string;
  readonly ledgerInvariantHolds: boolean;
  readonly durationMs: number;
}

interface AdversarialChaosReport {
  readonly schemaVersion: string;
  readonly allPassed: boolean;
  readonly totalMs: number;
  readonly receiptSha256: string;
  readonly proof9A: Proof9AResult;
  readonly proof9B: Proof9BResult;
  readonly proof9C: Proof9CResult;
  readonly proof9D: Proof9DResult;
  readonly proof9E: Proof9EResult;
  readonly markdownSummary: string;
}

interface AdversarialProofModule {
  readonly runAdversarialChaosProof: (options?: {
    readonly rootDir?: string;
  }) => Promise<AdversarialChaosReport>;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SWARM_ROOT = resolve(HERE, "..");
const PROOF_SCRIPT = resolve(SWARM_ROOT, "bench/adversarial-proof.mjs");
const DIST_INDEX = resolve(SWARM_ROOT, "dist/index.js");

describe("Suite #9: Zero-Mock Adversarial Chaos, Security & Fuzz E2E Proof", () => {
  it(
    "passes all 5 zero-mock adversarial chaos, security, worktree autofix, and budget fuzz proofs",
    async () => {
      expect(existsSync(DIST_INDEX), "dist/index.js must be built before running Suite #9").toBe(
        true,
      );
      expect(existsSync(PROOF_SCRIPT), "bench/adversarial-proof.mjs must exist").toBe(true);

      const scriptUrl = pathToFileURL(PROOF_SCRIPT).href;
      const mod = (await import(scriptUrl)) as unknown as AdversarialProofModule;
      const report = await mod.runAdversarialChaosProof({ rootDir: SWARM_ROOT });

      expect(report.schemaVersion).toBe("omega-swarm-adversarial-chaos/v1");
      expect(report.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(report.allPassed).toBe(true);

      // 9A: Live SIGKILL crash-recovery & zero-double-spend failover.
      expect(report.proof9A.passed).toBe(true);
      expect(report.proof9A.killSignal).toBe("SIGKILL");
      expect(report.proof9A.inFlightAbortedOnCrash).toBe(true);
      expect(report.proof9A.deadNodeDetected).toBe(true);
      expect(report.proof9A.failoverNodeId).not.toBe(report.proof9A.killedNodeId);
      expect(report.proof9A.revokedLeases).toBe(1);
      expect(report.proof9A.refundedMicroUsd).toBe("500000");
      expect(report.proof9A.overshootMicroUsd).toBe("0");
      expect(report.proof9A.ledgerInvariantHolds).toBe(true);
      expect(report.proof9A.outputSha256Verified).toBe(true);
      expect(report.proof9A.lostTasks).toBe(0);

      // 9B: Concurrent multi-client MCP control (stdio + 2x HTTP + 401 guard).
      expect(report.proof9B.passed).toBe(true);
      expect(report.proof9B.unauthHttpStatus).toBe(401);
      expect(report.proof9B.concurrentClients).toBe(3);
      expect(report.proof9B.distinctHttpSessions).toBe(true);
      expect(report.proof9B.sessionIsolated).toBe(true);
      expect(report.proof9B.stateConverged).toBe(true);

      // 9C: 5-attack zero-trust security & Merkle tamper battery.
      expect(report.proof9C.passed).toBe(true);
      expect(report.proof9C.attacksAttempted).toBe(5);
      expect(report.proof9C.attacksBlocked).toBe(5);
      expect(report.proof9C.detectionPct).toBe(100);
      expect(report.proof9C.forgedHmacBlocked).toBe(true);
      expect(report.proof9C.expiredReplayBlocked).toBe(true);
      expect(report.proof9C.childEscalationBlocked).toBe(true);
      expect(report.proof9C.oneByteTamperBlocked).toBe(true);
      expect(report.proof9C.corruptedSiblingBlocked).toBe(true);
      expect(report.proof9C.medianInclusionCheckUs).toBeLessThan(100);

      // 9D: Real 4-worktree git conflict + self-healing CI autofix loop.
      expect(report.proof9D.passed).toBe(true);
      expect(report.proof9D.worktreesSpawned).toBe(4);
      expect(report.proof9D.preWriteConflictBlocked).toBe(true);
      expect(report.proof9D.contractBroadcasts).toBe(1);
      expect(report.proof9D.mergeWaves).toBe(2);
      expect(report.proof9D.regressionDetected).toBe(true);
      expect(report.proof9D.autofixFinalState).toBe("ready_for_merge");
      expect(report.proof9D.finalMainSha).toMatch(/^[0-9a-f]{40}$/);
      expect(report.proof9D.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
      expect(report.proof9D.merkleLeaves).toBe(5);

      // 9E: 100-iteration concurrent atomic budget fuzzing across 5,000 nodes.
      expect(report.proof9E.passed).toBe(true);
      expect(report.proof9E.wavesExecuted).toBe(100);
      expect(report.proof9E.wavesPassed).toBe(100);
      expect(report.proof9E.nodeCount).toBe(5_000);
      expect(report.proof9E.deniedOverBudgetAttempts).toBeGreaterThan(0);
      expect(report.proof9E.overshootMicroUsd).toBe("0");
      expect(report.proof9E.ledgerInvariantHolds).toBe(true);

      // Scorecard markdown includes Suite #9 table and receipt SHA-256.
      expect(report.markdownSummary).toContain("Suite #9");
      expect(report.markdownSummary).toContain(report.receiptSha256);
    },
    60_000,
  );
});
