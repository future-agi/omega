import { randomUUID } from "node:crypto";
import type { AgentWorkflowStreamEvent } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioIndexedApprovalInput } from "./approval-recovery.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import type { StudioRunStore } from "./run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function openStore(kind: "SQLite" | "Postgres"): Promise<StudioRunStore> {
  if (kind === "SQLite") {
    const store = await StudioDevStore.open({ location: ":memory:" });
    cleanups.push(() => store.close());
    return store.runStore;
  }
  const schema = `omega_approval_dispatch_${randomUUID().replaceAll("-", "")}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const store = await createPostgresStudioRunStore(url!, { schema });
  cleanups.push(() => store.close());
  return store;
}

describe.each(["SQLite", "Postgres"] as const)("%s approval dispatch event log", (kind) => {
  it.skipIf(kind === "Postgres" && !url)("rejects a mismatched execution id without appending the root superstep or consuming the decision", async () => {
    const { index, events } = await openStore(kind);
    const runId = "run";
    const owner = { pid: process.pid, server: "server", attempt: "attempt" };
    const executionId = "expected-execution";
    const coreClaimId = "claim";
    const checkpointId = "checkpoint";
    const at = "2026-11-28T00:00:00.000Z";
    const input: StudioIndexedApprovalInput = { input: "release", studioApprovalRecovery: {
      version: 1, claimId: coreClaimId, checkpointId, decisions: { gate: true }
    } };
    await index.start({
      id: runId, workflowId: "flow", traceId: "trace", executionId, coreClaimId, createdAt: at, startedAt: at,
      workflow: { id: "flow", name: "Flow", nodes: [{ id: "target", kind: "input" }], edges: [] },
      input, steps: [], checkpoints: [{
        id: checkpointId, phase: "after_superstep", superstep: 0, createdAt: at,
        completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["target"], state: {}
      }]
    }, owner);
    const started = {
      kind: "workflow.started", workflowId: "flow", workflowRunId: executionId, traceId: "trace", timestamp: at
    } satisfies AgentWorkflowStreamEvent;
    await events.append(runId, owner.attempt, started);
    expect(await index.get(runId)).toMatchObject({ executionId, coreClaimId, lastCheckpointId: checkpointId, input, owner });

    const superstep = {
      ...started, kind: "workflow.superstep.started", workflowRunId: "different-execution", superstep: 1,
      currentNodeIds: ["target"]
    } satisfies AgentWorkflowStreamEvent;
    const result = await events.append(runId, owner.attempt, superstep, superstep.workflowRunId).catch((error: unknown) => error);
    expect.soft(result).toBeInstanceOf(Error);
    expect.soft(result).toHaveProperty("message",
      `Approval dispatch execution ID does not match the stored execution ID for Studio run ${runId}. ` +
      "Do not retry the approval. Give this run ID and the approval receipt ID, if available, to the Studio operator.");
    expect.soft(await events.list(runId)).toEqual([{ seq: 1, event: started }]);
    expect((await index.get(runId))?.input).toEqual(input);
  });
});
