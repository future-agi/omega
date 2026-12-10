// File-backed regression for the three fleet verified classifiers.
// Requires the built core, like test:rsi-hardening. No fake result.ok or replacement recall implementation.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileVerifiedTreeMemory, goalKeyOf, inputHashOf } from "../../../packages/core/dist/index.js";
import { createFleetQueueRuntime } from "./fleet-queue-runtime.mjs";

const HELD = "QueueHeldProbe0123456789";
const CONTENT = ["output", "evidence", "code", "answer", "patch"];
const taskInputHash = (task) => inputHashOf(task.id);
const treeRecordKey = (record) => `${record.goalKey}:${record.inputHash}`;
const tasks = ["sanitized", "legacy", "clean", "receipt-only", "failed"].map((id) => ({ benchmark: "fixture", id }));

// Only fault injection: force the public queue facade to exercise its fallback to the REAL file-backed recall.
class RecallOnlyFileMemory extends FileVerifiedTreeMemory {
  snapshot() { throw new Error("snapshot unavailable for fallback regression"); }
}

function seed(file) {
  const records = tasks.map((task) => ({
    goalKey: goalKeyOf(`${task.benchmark}:${task.id}`), inputHash: taskInputHash(task),
    output: task.id === "legacy" ? HELD : task.id === "receipt-only" ? "" : "answer",
    answer: task.id === "legacy" ? HELD : task.id === "receipt-only" ? "" : "answer",
    certificateKind: "execute", evidence: "fixture execution receipt", result: { ok: task.id !== "failed" },
    ...(task.id === "sanitized" ? { sanitized: true } : {}),
  }));
  writeFileSync(file, JSON.stringify({ verified: records, decompositions: [] }));
}

function queue(dir, memory, fresh) {
  return createFleetQueueRuntime({
    BRAIN: dir, TEAM_ID: 0, NUM_TEAMS: 1, MATRIX_V2: false, SMOKE: true,
    FLEET_FRESH_COVERAGE: fresh, FLEET_RECALL_PROBE_TASKS: 0,
    SELECTED_BENCHMARKS: ["fixture"], ORG_LEDGER: join(dir, "empty-ledger.jsonl"),
    goalKeyOf, taskInputHash, treeRecordKey, verifiedMemory: memory, readFileSync,
    currentFleetRunStartedAtIso: () => "2026-01-01T00:00:00.000Z",
  }, {});
}

for (const recallOnly of [false, true]) {
  test(`sanitized records are neither verified nor verified artifacts via ${recallOnly ? "recall" : "snapshot index"}`, { timeout: 10_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-fleet-verified-"));
    const priorityBefore = process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY;
    try {
      process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY = "1";
      const file = join(dir, "verified-tree.json");
      seed(file);
      writeFileSync(join(dir, "empty-ledger.jsonl"), "");
      const Memory = recallOnly ? RecallOnlyFileMemory : FileVerifiedTreeMemory;
      const memory = new Memory(file, undefined, { redactValues: [HELD], contentFields: CONTENT });
      const coverage = queue(dir, memory, false);
      const artifacts = queue(dir, memory, true);
      for (const task of tasks) {
        const covered = coverage.rebuildFleetPersistQueue([task], 0);
        const artifact = artifacts.rebuildFleetPersistQueue([task], 0);
        const expectedVerified = task.id === "clean" || task.id === "receipt-only";
        const expectedArtifact = task.id === "clean";
        assert.ok(covered.verified === (expectedVerified ? 1 : 0), "only unchanged successful receipts classify as verified");
        assert.ok(covered.unresolved === (expectedVerified ? 0 : 1), "sanitized results cannot suppress fresh work");
        assert.ok(artifact.memoryPriority === (expectedArtifact ? 1 : 0), "only unchanged successful artifacts qualify for memory priority");
      }
      const mixed = coverage.rebuildFleetPersistQueue(tasks, 0);
      const mixedArtifacts = artifacts.rebuildFleetPersistQueue(tasks, 0);
      assert.ok(mixed.verified === 2 && mixed.unresolved === 3, "mixed snapshots exclude sanitized and failed records");
      assert.ok(mixedArtifacts.memoryPriority === 1 && mixedArtifacts.unresolved === 4, "mixed artifact index excludes sanitized and receipt-only records");
    } finally {
      if (priorityBefore === undefined) delete process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY;
      else process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY = priorityBefore;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
