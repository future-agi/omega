// A managed revision on a run store URL uses core's run records as the URL opens them (openStudioRunStoreUrl): a
// PostgresWorkflowRunStore instance, whose saveIfOwned, get and list are class methods, not own properties. A managed run's
// final save and a managed Continue go through that store's saveIfOwned (its ownership guard runs in core's save). Runs
// only when OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunOutput, type AgentWorkflowStreamEvent } from "@omega/core";
import { StudioRunRegistry } from "../active-runs.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { claimStudioContinuation, releaseStudioContinuation } from "./continue.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl, type StudioRunStoreUrlStores } from "./run-store-url.js";
import type { StudioRunOwner } from "./run-index.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const RUN = "core-runs-run";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = {
  id: "core-runs-flow", name: "Core runs flow", outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "decision" }, { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }],
  edges: [{ id: "input-mid", source: "input", target: "mid" }, { id: "mid-final", source: "mid", target: "final" }]
};
const input = { input: { value: "v" } };
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;

describe.skipIf(url === undefined || url === "")("a managed revision with core's Postgres run records (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function open(label: string): Promise<{ opened: StudioRunStoreUrlStores; pool: PostgresPool }> {
    const schema = `omega_core_runs_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const opened = await openStudioRunStoreUrl(url!, { schema });
    cleanups.push(() => opened.close());
    const pool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    return { opened, pool };
  }
  async function admit(pool: PostgresPool, revision: number, generation: number) {
    await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
      VALUES ($1, 'dep-1', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'prepared')`, [key(revision)]);
    await transaction(pool, "admit", async (sql) => {
      const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
      await sql("INSERT INTO studio_admission_ledger VALUES ('dep-1', $1, NULL, $2, $3, NULL, NULL)", [generation + 1, key(revision), current?.identity ?? null]);
      if (current === undefined) await sql("INSERT INTO studio_admission VALUES ('dep-1', $1, $2)", [generation + 1, key(revision)]);
      else await sql("UPDATE studio_admission SET generation = $1, identity = $2 WHERE deployment_id = 'dep-1'", [generation + 1, key(revision)]);
      await sql("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = 'dep-1' AND phase = 'active'");
      await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(revision)]);
    });
  }

  it("a managed run on the Postgres store saves its core record through core's Postgres run store", async () => {
    const { opened, pool } = await open("save");
    await admit(pool, 1, 0);
    const at = new Date().toISOString();
    const output = {
      id: RUN, workflowId: workflow.id, traceId: TRACE, status: "succeeded", startedAt: at, endedAt: at, supersteps: 1, output: "ok", steps: [], checkpoints: []
    } as unknown as AgentWorkflowRunOutput;
    const ctx = {
      fixture: {
        workflow,
        app: {
          async runWorkflow(_workflow: unknown, _input: unknown, given: unknown) {
            const options = given as { onEvent(event: AgentWorkflowStreamEvent): unknown };
            await options.onEvent({ kind: "workflow.started", timestamp: at, workflowId: workflow.id, workflowRunId: RUN, traceId: TRACE } as AgentWorkflowStreamEvent);
            return output;
          },
          async resumeWorkflow() { throw new Error("unexpected resume"); }
        }
      },
      runs: opened.runs, index: opened.store.index, events: opened.store.events, registry: new StudioRunRegistry(), server: "core-runs-server", runtime: runtime(1)
    } as unknown as StudioExecutionContext;
    const execution = startStudioExecution(ctx, { kind: "run", request: { input: "fixture" } });
    void execution.started.catch(() => undefined);
    const record = await execution.completed;
    expect(record.id).toBe(RUN);
    expect((await opened.runs.get(RUN))?.status).toBe("succeeded");
    expect((await opened.store.index.get(RUN))?.status).toBe("succeeded");
  });

  it("a managed Continue on the Postgres store claims and releases with core's Postgres run store", async () => {
    const { opened, pool } = await open("continue");
    await admit(pool, 1, 0);
    const run = await new AgentWorkflowRunner({}).run(workflow, input);
    const checkpoint = run.checkpoints[0]!;
    await opened.store.index.start({
      id: RUN, workflowId: workflow.id, traceId: run.traceId, executionId: RUN, createdAt: run.startedAt, startedAt: run.startedAt,
      workflow, input, steps: run.steps.filter((step) => step.superstep <= checkpoint.superstep), checkpoints: [checkpoint], status: "paused"
    }, undefined);
    const owner: StudioRunOwner = { pid: process.pid, server: "core-runs-server", attempt: "k1", runtime: runtime(1) };
    const context = { fixture: { workflow }, runs: opened.runs, index: opened.store.index, events: opened.store.events };
    const continuation = await claimStudioContinuation(context, RUN, {}, owner);
    expect((await opened.store.index.get(RUN))?.owner?.attempt).toBe("k1");
    await releaseStudioContinuation(context, continuation);
    expect((await opened.store.index.get(RUN))?.status).toBe("paused");
  });
});
