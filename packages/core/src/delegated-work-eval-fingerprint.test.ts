import { describe, expect, it } from "vitest";
import {
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt
} from "./delegated-work.js";
import { InMemoryOmegaDelegatedWorkArtifactStore } from "./delegated-work-store.js";

function poolReceipt(options: { readonly exitCode?: number } = {}) {
  return createOmegaDelegatedWorkerSupervisorPoolReceipt({
    receiptId: "supervisor-pool-determinism-source",
    poolId: "core-worker-pool",
    createdAt: "2026-06-01T09:16:00.000Z",
    supervisor: { id: "agent:main", kind: "agent" },
    planId: "manager-worker-swarm",
    sessionId: "dispatch_manager_worker_swarm",
    workerExecutionMode: "sequential",
    workerConcurrency: 1,
    workers: [
      {
        workerId: "subagent:runtime-builder",
        adapterRecordId: "adapter-runtime-builder",
        roles: ["implementer"],
        capabilityRefs: ["code_edit"],
        deliveryIds: ["delivery-runtime-adapter"],
        delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
        attempts: 1,
        processed: 1,
        acknowledged: 1,
        failed: 0,
        exitCode: options.exitCode ?? 0
      }
    ]
  });
}

const EVAL_OPTIONS = {
  supervisorPoolRecordId: "supervisor-pool-record-core",
  supervisorPoolRecordRef: "omega://delegated-work-artifact-records/supervisor-pool-record-core"
} as const;

describe("worker supervisor pool eval fingerprints", () => {
  it("is content-addressed: identical inputs fingerprint the same at different evaluation times", () => {
    const receipt = poolReceipt();
    const first = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
      ...EVAL_OPTIONS,
      evaluatedAt: "2026-06-01T09:17:00.000Z"
    });
    const second = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
      ...EVAL_OPTIONS,
      evaluatedAt: "2026-06-01T09:41:00.000Z"
    });

    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.evalId).toBe(first.evalId);
    expect(second.score).toBe(first.score);
    expect(second.status).toBe(first.status);
    // evaluatedAt stays per-run record identity; it just does not salt the fingerprint.
    expect(first.evaluatedAt).toBe("2026-06-01T09:17:00.000Z");
    expect(second.evaluatedAt).toBe("2026-06-01T09:41:00.000Z");
  });

  it("still moves when the evaluated result changes", () => {
    const passing = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(poolReceipt(), {
      ...EVAL_OPTIONS,
      evaluatedAt: "2026-06-01T09:17:00.000Z"
    });
    const failing = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(poolReceipt({ exitCode: 1 }), {
      ...EVAL_OPTIONS,
      evaluatedAt: "2026-06-01T09:17:00.000Z"
    });

    expect(failing.score).not.toBe(passing.score);
    expect(failing.fingerprint).not.toBe(passing.fingerprint);
  });

  it("still moves when an evaluated input changes", () => {
    const receipt = poolReceipt();
    const evaluated = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
      ...EVAL_OPTIONS,
      evaluatedAt: "2026-06-01T09:17:00.000Z"
    });
    const otherSource = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
      supervisorPoolRecordId: "supervisor-pool-record-other",
      supervisorPoolRecordRef: "omega://delegated-work-artifact-records/supervisor-pool-record-other",
      evaluatedAt: "2026-06-01T09:17:00.000Z"
    });

    expect(otherSource.fingerprint).not.toBe(evaluated.fingerprint);
  });

  it("lets the artifact store content-address two identical eval runs onto one record", async () => {
    const receipt = poolReceipt();
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const first = await store.save({
      artifact: evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
        ...EVAL_OPTIONS,
        evaluatedAt: "2026-06-01T09:17:00.000Z"
      }),
      source: "omega-cli:delegated-work-worker-pool-eval"
    });
    const second = await store.save({
      artifact: evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
        ...EVAL_OPTIONS,
        evaluatedAt: "2026-06-01T09:41:00.000Z"
      }),
      source: "omega-cli:delegated-work-worker-pool-eval"
    });

    expect(second.id).toBe(first.id);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(await store.list({ kind: "worker_supervisor_pool_eval" })).toHaveLength(1);
  });

  it("re-saves an identical eval under a pinned record id instead of failing on identity conflict", async () => {
    // `omega delegated-work worker-pool-eval --eval-record-id <id>` pins the record id, so a
    // timestamp-salted fingerprint made the second run of the same eval throw an identity conflict.
    const receipt = poolReceipt();
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const save = async (evaluatedAt: string) => store.save({
      id: "worker-pool-eval-pinned-record",
      artifact: evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, { ...EVAL_OPTIONS, evaluatedAt }),
      source: "omega-cli:delegated-work-worker-pool-eval"
    });

    const first = await save("2026-06-01T09:17:00.000Z");
    await expect(save("2026-06-01T09:41:00.000Z")).resolves.toMatchObject({
      id: first.id,
      fingerprint: first.fingerprint
    });
  });
});
