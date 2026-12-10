import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import {
  WORKFLOW_RUN_CLAIM_METADATA_KEY,
  WorkflowRunClaimError,
  claimWaitingWorkflowRun,
  releaseWorkflowRunClaim,
  saveClaimedWorkflowRun,
  workflowRunClaimId
} from "./workflow-run-claim.js";
import { continueWorkflowRunRecord, workflowRunContinuations } from "./workflow-run-lineage.js";
import {
  FileWorkflowRunStore,
  InMemoryWorkflowRunStore,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "./workflow-runs.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunOutput } from "./workflow.js";

import { EchoModelProvider, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool } from "./index.js";

const workflow: AgentWorkflow = {
  id: "reply-workflow",
  name: "Reply Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "final", kind: "output" }
  ],
  edges: [
    { id: "input-reply", source: "input", target: "reply" },
    { id: "reply-final", source: "reply", target: "final" }
  ]
};

function run(id: string, status: "waiting" | "succeeded"): AgentWorkflowRunOutput {
  return {
    id,
    workflowId: workflow.id,
    traceId: `trace_${id}`,
    status,
    supersteps: 2,
    startedAt: "2026-09-01T00:00:00.000Z",
    endedAt: "2026-09-01T00:00:01.000Z",
    output: status === "waiting" ? null : "done",
    steps: [],
    checkpoints: []
  } as unknown as AgentWorkflowRunOutput;
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-run-claim-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const stores: Record<string, () => Promise<WorkflowRunStore>> = {
  memory: async () => new InMemoryWorkflowRunStore(),
  file: async () => new FileWorkflowRunStore(path.join(await tempDir(), "runs.json")),
  sqlite: async () => {
    const store = await SqliteWorkflowRunStore.open(path.join(await tempDir(), "runs.sqlite"));
    cleanup.push(async () => store.close());
    return store;
  }
};

for (const [name, open] of Object.entries(stores)) {
  describe(`claimWaitingWorkflowRun (${name} store)`, () => {
    it("refuses a stale checkpoint after wait -> refund -> wait without repeating the refund", async () => {
      let refunds = 0;
      const flow: AgentWorkflow = {
        ...workflow,
        nodes: [
          ...workflow.nodes.filter((node) => node.id !== "final"),
          { id: "refund", kind: "tool", config: { tool: "refund", arguments: {} } },
          { id: "receipt", kind: "wait", config: { resumeKey: "receipt" } },
          { id: "final", kind: "output" }
        ],
        edges: [workflow.edges[0]!,
          { id: "reply-refund", source: "reply", target: "refund" },
          { id: "refund-receipt", source: "refund", target: "receipt" },
          { id: "receipt-final", source: "receipt", target: "final" }]
      };
      const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools: new ToolRegistry().register(defineTool({ name: "refund", description: "Refund once.", inputSchema: {},
          execute: () => ({ refunds: ++refunds }) }))
      }) });
      const input = { input: "order" };
      const first = await runner.run(flow, input);
      const staleCheckpoint = first.checkpoints.at(-1)!;
      const store = await open();
      const parked = await store.save({ workflow: flow, input, run: first });
      const claim = await claimWaitingWorkflowRun(store, parked.id);
      const resumedInput = { ...input, metadata: { workflowResumes: { "customer-reply": true } } };
      const second = await runner.resume(flow, resumedInput, { checkpoint: staleCheckpoint, previousSteps: first.steps });
      expect(second.status).toBe("waiting");
      await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({ record: claim.record, workflow: flow,
        input: resumedInput, run: second, checkpointId: staleCheckpoint.id, source: "first" }), claim.claimId);
      await expect(claimWaitingWorkflowRun(store, parked.id, { expectedCheckpointId: staleCheckpoint.id }))
        .rejects.toMatchObject({ refusal: "checkpoint_changed" });
      expect(refunds).toBe(1);
      const fresh = await claimWaitingWorkflowRun(store, parked.id, { expectedCheckpointId: second.checkpoints.at(-1)!.id });
      expect(fresh.record.input).toEqual(resumedInput);
      expect(fresh.record.run.checkpoints.at(-1)?.id).toBe(second.checkpoints.at(-1)!.id);
    });

    it("lets exactly one of two concurrent claims resume a waiting run", async () => {
      const store = await open();
      const parked = await store.save({ workflow, input: { input: "T-1" }, run: run("run_wait", "waiting") });

      const outcomes = await Promise.allSettled([
        claimWaitingWorkflowRun(store, parked.id, { source: "email-1" }),
        claimWaitingWorkflowRun(store, parked.id, { source: "email-2" })
      ]);
      const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
      const lost = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0]!.reason).toBeInstanceOf(WorkflowRunClaimError);
      expect((lost[0]!.reason as WorkflowRunClaimError).refusal).toBe("already_claimed");

      // The claimed run is still listed as waiting.
      const claimed = await store.get(parked.id);
      expect(claimed?.status).toBe("waiting");
      expect(workflowRunClaimId(claimed)).toBe((won[0] as PromiseFulfilledResult<{ claimId: string }>).value.claimId);
    });

    it("saves the continuation under the claim, drops the marker, and refuses a later claim", async () => {
      const store = await open();
      const parked = await store.save({ workflow, input: { input: "T-1" }, run: run("run_wait", "waiting") });
      const { claimId, record } = await claimWaitingWorkflowRun(store, parked.id);

      const saved = await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({
        record,
        workflow,
        input: record.input,
        run: run("run_resumed", "succeeded"),
        checkpointId: "cp_wait",
        source: "email"
      }), claimId);
      expect(saved.status).toBe("succeeded");
      expect(saved.metadata?.[WORKFLOW_RUN_CLAIM_METADATA_KEY]).toBeUndefined();
      expect(workflowRunContinuations(saved)).toHaveLength(1);

      await expect(claimWaitingWorkflowRun(store, parked.id)).rejects.toMatchObject({ refusal: "not_waiting" });
      await expect(claimWaitingWorkflowRun(store, "run_missing")).rejects.toMatchObject({ refusal: "not_found" });
    });

    it("refuses a continuation whose claim was released, and allows a new claim after release", async () => {
      const store = await open();
      const parked = await store.save({ workflow, input: { input: "T-1" }, run: run("run_wait", "waiting") });
      const first = await claimWaitingWorkflowRun(store, parked.id);
      expect(await releaseWorkflowRunClaim(store, parked.id, first.claimId)).toBe(true);
      expect(await releaseWorkflowRunClaim(store, parked.id, first.claimId)).toBe(false);

      const second = await claimWaitingWorkflowRun(store, parked.id);
      const continuation = continueWorkflowRunRecord({
        record: first.record,
        workflow,
        input: first.record.input,
        run: run("run_resumed", "succeeded"),
        checkpointId: "cp_wait",
        source: "email"
      });
      await expect(saveClaimedWorkflowRun(store, continuation, first.claimId)).rejects.toMatchObject({ refusal: "claim_lost" });
      const stored = (await store.get(parked.id)) as WorkflowRunRecord;
      expect(stored.status).toBe("waiting");
      expect(workflowRunClaimId(stored)).toBe(second.claimId);
    });
  });
}

describe("claimWaitingWorkflowRun on a store without saveIf", () => {
  it("falls back to read-check-save", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const store: WorkflowRunStore = { save: (r) => inner.save(r), get: (id) => inner.get(id), list: (s) => inner.list(s) };
    const parked = await store.save({ workflow, input: { input: "T-1" }, run: run("run_wait", "waiting") });
    const claim = await claimWaitingWorkflowRun(store, parked.id);
    await expect(claimWaitingWorkflowRun(store, parked.id)).rejects.toMatchObject({ refusal: "already_claimed" });
    expect(await releaseWorkflowRunClaim(store, parked.id, claim.claimId)).toBe(true);
  });
});
