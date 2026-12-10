import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmega, FileWorkflowRunStore, releaseWorkflowRunClaim, workflowRunClaimId, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { startStudioServer, StudioDevStore, StudioWorkerExited, openStudioRunStoreUrl } from "../index.js";
import { remoteProject } from "../worker/remote-project.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cases = ["SQLite", ...(url ? ["Postgres"] : []), "configured FileWorkflowRunStore"] as const;

it.each(cases)("documented offline recovery locates the stranded approval claim: %s", async (kind) => {
  const fixtures = fileURLToPath(new URL("../../../../.omega/approval-claim-recovery-842r7", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "case-"));
  const location = path.join(root, "studio.sqlite");
  const schema = `omega_approval_recovery_${randomUUID().replaceAll("-", "")}`;
  const configuredPath = kind === "configured FileWorkflowRunStore" ? path.join(root, "core.json") : undefined;
  async function open() {
    if (kind !== "Postgres") return StudioDevStore.open({ location, ...(configuredPath === undefined ? {} : { runs: new FileWorkflowRunStore(configuredPath) }) });
    const external = await openStudioRunStoreUrl(url!, { schema });
    return StudioDevStore.open({ location, runs: external.runs, runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects,
      interrupts: external.store.interrupts, deletion: external.store.deletion, close: () => external.close()
    } });
  }
  const model = functionModel({ id: "approval-recovery", respond: () => "completed" });
  const agents = [{ id: "agent", name: "Agent", instructions: "Answer", model: model.id, tools: [] }];
  const app = createOmega({ agents, providers: [model], autoTracing: false });
  const workflow: AgentWorkflow = {
    id: "flow", name: "Flow", entryNodeIds: ["input"], outputNodeId: "answer",
    nodes: [{ id: "input", kind: "input" }, { id: "review", kind: "approval", config: { approvalId: "review" } },
      { id: "answer", kind: "agent", config: { agentId: "agent" } }],
    edges: [{ id: "one", source: "input", target: "review" }, { id: "two", source: "review", target: "answer" }]
  };
  let firstResume = true;
  const project = remoteProject({ root, source: "manifest", name: "Flow", secretValues: [], tracing: "off", entries: [
    { id: "flow", kind: "workflow", label: "Flow", source: { module: "unused.ts", export: "flow" },
      configuredModels: [{ id: model.id, provider: "test", displayName: model.id, available: true }],
      body: { workflow, agents, tools: [], runnable: true } }
  ] }, 1, async (_generation, { from, options, input }) => {
    if (from === undefined) return app.runWorkflow(workflow, input, options);
    if (firstResume) {
      firstResume = false;
      throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
    }
    return app.resumeWorkflow(workflow, input, { ...options, ...from });
  });
  async function withServer<T>(operation: (client: StudioClient) => Promise<T>) {
    const devStore = await open();
    try {
      const server = await startStudioServer({ project, devStore });
      try { return await operation(new StudioClient({ baseUrl: server.url, token: server.token })); }
      finally { await server.close(); }
    } finally { await devStore.close(); }
  }
  try {
    const { runId, approval } = await withServer(async client => {
      const run = await client.run({ entry: "flow", input: "go" });
      expect(run.status).toBe("waiting");
      const checkpointId = run.lastCheckpointId!;
      const approval = { checkpointId, approval: { nodeId: "review", approved: true } };
      await expect(client.resume(run.id, approval)).rejects.toMatchObject({ status: 503 });
      expect((await client.getRun(run.id)).status).toBe("waiting");
      await expect(client.send("POST", `/studio/v1/runs/${run.id}/continue`, { checkpointId })).rejects.toMatchObject({ status: 409 });
      await expect(client.resume(run.id, approval)).rejects.toMatchObject({ status: 409 });
      expect(model.calls).toBe(0);
      return { runId: run.id, approval };
    });

    async function release(runs: WorkflowRunStore) {
      const claimId = workflowRunClaimId(await runs.get(runId));
      expect(claimId).toEqual(expect.any(String));
      expect(await releaseWorkflowRunClaim(runs, runId, claimId!)).toBe(true);
    }
    const defaultStore = kind === "Postgres" ? await openStudioRunStoreUrl(url!, { schema }) : await StudioDevStore.open({ location });
    try {
      if (configuredPath === undefined) await release(defaultStore.runs);
      else expect(workflowRunClaimId(await defaultStore.runs.get(runId))).toBeUndefined();
    } finally { await defaultStore.close(); }
    if (configuredPath !== undefined) await release(new FileWorkflowRunStore(configuredPath));

    await withServer(async client => {
      expect((await client.resume(runId, approval)).status).toBe("succeeded");
    });
    expect(model.calls).toBe(1);
  } finally {
    if (kind === "Postgres") await dropPostgresStudioRunStoreSchema(url!, schema);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
