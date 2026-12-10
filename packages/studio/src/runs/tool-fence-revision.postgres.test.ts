// The tool-call fence of a managed revision's attempt on the Postgres run store: before a tool body runs, the attempt's
// ownership is checked in the store's own revision gate (withAttempt), and the tool's event is then recorded under the
// same kind of gate; a lease that ended stops the call at the fence, before its event is stored. Driven through
// startStudioExecution with an app that reaches the step hooks the way a workflow's tool node does. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow, AgentWorkflowRunOutput, AgentWorkflowStreamEvent, WorkflowRunRecord, WorkflowRunStore } from "@omega/core";
import { StudioRunRegistry } from "../active-runs.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const RUN = "tool-fence-run";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = {
  id: "tool-fence-flow", name: "Tool fence flow", entryNodeIds: ["input"], outputNodeId: "next",
  nodes: [{ id: "input", kind: "input" }, { id: "next", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-next", source: "input", target: "next" }]
};
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;

/** Core's records: saved in memory through saveIfOwned, the method a managed completion uses (own methods, as it reads them). */
function memoryRuns(): WorkflowRunStore {
  const saved = new Map<string, WorkflowRunRecord>();
  const keep = (create: { readonly run: { readonly id: string; readonly status: string } }) => {
    const record = { ...create, id: create.run.id, status: create.run.status } as unknown as WorkflowRunRecord;
    saved.set(record.id, record);
    return record;
  };
  return {
    get: async (id: string) => saved.get(id),
    list: async () => [...saved.values()],
    save: async (create: never) => keep(create),
    saveIf: async (id: string, build: (current: WorkflowRunRecord | undefined) => unknown) => {
      const create = build(saved.get(id));
      return create === undefined ? undefined : keep(create as never);
    },
    saveIfOwned: async (id: string, _owner: unknown, build: (current: WorkflowRunRecord | undefined) => unknown) => {
      const create = build(saved.get(id));
      return create === undefined ? undefined : keep(create as never);
    }
  } as unknown as WorkflowRunStore;
}

type Seen = { gateCallsBeforeTool?: number; gateCallsAtTool?: number; fenced?: unknown };
type StepHooks = { beforeToolNode(ctx: Record<string, unknown>): Promise<void> };
type RunOptions = { onEvent(event: AgentWorkflowStreamEvent): unknown; stepHooks: StepHooks };

describe.skipIf(url === undefined || url === "")("the tool-call fence on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    const schema = `omega_tool_fence_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store: PostgresStudioRunStore = await createPostgresStudioRunStore(url!, { schema, max: 4 });
    cleanups.push(() => store.close());
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    return { store, pool };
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
  const end = (pool: PostgresPool, revision: number) => pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(revision)]);
  const kinds = async (pool: PostgresPool) =>
    (await pool.query("SELECT kind FROM studio_run_events WHERE run_id = $1 ORDER BY seq", [RUN])).rows.map((row) => String(row.kind));

  /** One managed attempt whose app emits its first event, then reaches a tool node's hook (`beforeTool` runs in between). */
  function execute(store: PostgresStudioRunStore, beforeTool: () => Promise<void>, seen: Seen, gates: { mock: { calls: unknown[] } }) {
    const at = new Date().toISOString();
    const event = (kind: AgentWorkflowStreamEvent["kind"]): AgentWorkflowStreamEvent =>
      ({ kind, timestamp: at, workflowId: workflow.id, workflowRunId: RUN, traceId: TRACE }) as AgentWorkflowStreamEvent;
    const output: AgentWorkflowRunOutput = {
      id: RUN, workflowId: workflow.id, traceId: TRACE, status: "succeeded", startedAt: at, endedAt: at, supersteps: 1, output: "ok", steps: [], checkpoints: []
    } as unknown as AgentWorkflowRunOutput;
    const ctx = {
      fixture: {
        workflow,
        app: {
          async runWorkflow(_workflow: unknown, _input: unknown, given: unknown) {
            const options = given as RunOptions;
            await options.onEvent(event("workflow.started"));
            await beforeTool();
            seen.gateCallsBeforeTool = gates.mock.calls.length;
            try {
              await options.stepHooks.beforeToolNode({
                workflow, workflowRunId: RUN, traceId: TRACE, node: { id: "next", kind: "tool" }, callId: "call-1", toolName: "lookup", tool: undefined, arguments: {}
              });
            } catch (error) { seen.fenced = error; throw error; }
            seen.gateCallsAtTool = gates.mock.calls.length;
            return output;
          },
          async resumeWorkflow() { throw new Error("unexpected resume"); }
        }
      },
      runs: memoryRuns(), index: store.index, events: store.events, registry: new StudioRunRegistry(), server: "tool-fence-server", runtime: runtime(1)
    } as unknown as StudioExecutionContext;
    const execution = startStudioExecution(ctx, { kind: "run", request: { input: "fixture" } });
    void execution.started.catch(() => undefined);
    return execution.completed.then(() => undefined, () => undefined);
  }

  it("a Postgres-gated tool call on a managed revision records under the gate", async () => {
    const { store, pool } = await open("live");
    await admit(pool, 1, 0);
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const attempt = vi.spyOn(PostgresRevisionOwnership.prototype, "withAttempt");
    const seen: Seen = {};
    await execute(store, async () => undefined, seen, attempt);
    expect(seen.fenced).toBeUndefined();
    // The first event started the run under the current admission. The tool node made two gates: its fence, then its own event.
    expect(admission).toHaveBeenCalledTimes(1);
    expect(seen.gateCallsAtTool! - seen.gateCallsBeforeTool!).toBe(2);
    expect(await kinds(pool)).toEqual(expect.arrayContaining(["workflow.started", "studio.tool.started"]));
  });

  it("a managed tool call whose lease ended is stopped at the gate before its tool event is recorded", async () => {
    const { store, pool } = await open("ended");
    await admit(pool, 1, 0);
    const attempt = vi.spyOn(PostgresRevisionOwnership.prototype, "withAttempt");
    const seen: Seen = {};
    await execute(store, async () => { await end(pool, 1); }, seen, attempt);
    expect((seen.fenced as Error | undefined)?.message).toBe("Revision ownership lost");
    expect(seen.gateCallsAtTool).toBeUndefined();
    expect(await kinds(pool)).toEqual(["workflow.started"]);
  });
});
