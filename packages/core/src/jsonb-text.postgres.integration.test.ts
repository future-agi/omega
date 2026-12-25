// Texts that Postgres refuses, saved through each Postgres store against a REAL server: a fake client takes any text, so
// only a server shows that a record is kept. Runs only when OMEGA_TEST_POSTGRES_URL names one, in a schema of its own.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWorkQueue,
  createWorkQueuePostgresEventStore,
} from "./harness-os/process-queue/index.js";
import {
  createAgentProcessKernelPostgresSnapshotStore,
  loadProcessKernel,
} from "./harness-os/runtime/durable-process-kernel.js";
import { runPsqlStatement } from "./harness-os/runtime/psql-bridge.js";
import {
  createDurableSociety,
  loadDurableSociety,
} from "./harness-os/runtime/society-persistence.js";
import { createSocietyPostgresStore } from "./harness-os/runtime/society-postgres-store.js";
import { createSocietyScheduler } from "./harness-os/society/index.js";
import { PostgresThreadStore } from "./postgres-thread-store.js";
import { PostgresWorkflowRunStore, type PostgresQueryable } from "./postgres-workflow-run-store.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "./index.js";
import type { WorkflowRunCreate } from "./workflow-runs.js";

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const SCHEMA = `omega_odd_text_${process.pid}_${Date.now().toString(36)}`;
const ODD = "a NUL \u0000, half \ud83d, whole \u{1f600}, spelled \\u0000";
const KEPT = "a NUL \ufffd, half \ufffd, whole \u{1f600}, spelled \\u0000";
const AT = "2026-11-18T00:00:00.000Z";

const psql = (statement: string): string =>
  runPsqlStatement({
    command: process.env.OMEGA_TEST_PSQL?.trim() || "psql",
    connectionString: CONNECTION,
    statement,
  });

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value))
    return `'{${value
      .map((item) => `"${String(item).replace(/["\\]/g, "\\$&")}"`)
      .join(",")
      .replace(/'/g, "''")}}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** One statement per call, its rows as JSON. */
const client: PostgresQueryable = {
  async query(text, values = []) {
    const sql = text.replace(/\$(\d+)/g, (_match, index: string) =>
      literal(values[Number(index) - 1]),
    );
    if (!/^SELECT\s/i.test(sql)) {
      psql(sql);
      return { rows: [] };
    }
    return {
      rows: JSON.parse(
        psql(`SELECT coalesce(json_agg(q), '[]'::json) FROM (${sql}) q`).trim(),
      ) as Record<string, unknown>[],
    };
  },
};

const workflow: AgentWorkflow = {
  id: "odd",
  name: "Odd",
  entryNodeIds: ["input"],
  outputNodeId: "input",
  nodes: [{ id: "input", kind: "input" }],
  edges: [],
};
const checkpoint: AgentWorkflowCheckpoint = {
  id: "c1",
  phase: "after_superstep",
  superstep: 0,
  createdAt: AT,
  completedNodeIds: ["input"],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [],
  state: { answer: ODD },
};
const run = (id: string): WorkflowRunCreate => ({
  workflow,
  input: { input: ODD },
  createdAt: AT,
  run: {
    id,
    workflowId: "odd",
    traceId: "t",
    status: "succeeded",
    startedAt: AT,
    endedAt: AT,
    supersteps: 1,
    output: { answer: ODD },
    steps: [],
    checkpoints: [checkpoint],
  },
});

describe.skipIf(CONNECTION === "")(
  "a text that Postgres refuses (OMEGA_TEST_POSTGRES_URL)",
  { timeout: 60_000 },
  () => {
    beforeAll(() => {
      psql(`CREATE SCHEMA "${SCHEMA}"`);
    });
    afterAll(() => {
      psql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    });

    it("is refused by the server as it is", () => {
      expect(() => psql(`SELECT ${literal(JSON.stringify("\u0000"))}::jsonb`)).toThrow();
      expect(() => psql(`SELECT ${literal(JSON.stringify("\ud83d"))}::jsonb`)).toThrow();
    });

    it("does not lose a run: the caller gets it as it was, the stored record holds the sign", async () => {
      const store = new PostgresWorkflowRunStore({ client, schema: SCHEMA });
      expect((await store.save(run("r1"))).run.output).toEqual({ answer: ODD });
      const kept = (await store.get("r1"))!;
      expect(kept).toMatchObject({
        input: { input: KEPT },
        run: {
          status: "succeeded",
          output: { answer: KEPT },
          checkpoints: [{ state: { answer: KEPT } }],
        },
      });
    });

    it("does not lose a checkpoint", async () => {
      const store = new PostgresWorkflowRunStore({ client, schema: SCHEMA });
      const entry = {
        workflow,
        input: { input: ODD },
        runId: "r2",
        workflowId: "odd",
        traceId: "t",
        status: "running" as const,
        startedAt: AT,
        endedAt: AT,
        supersteps: 1,
      };
      await store.appendCheckpoint({ ...entry, checkpoint, isFirst: true });
      await store.appendCheckpoint({
        ...entry,
        supersteps: 2,
        checkpoint: { ...checkpoint, id: "c2", superstep: 1 },
        isFirst: false,
      });
      expect(
        (await store.get("r2"))?.run.checkpoints.map((item) => [item.id, item.state.answer]),
      ).toEqual([
        ["c1", KEPT],
        ["c2", KEPT],
      ]);
    });

    it("does not lose a message", async () => {
      const threads = new PostgresThreadStore({ client, schema: SCHEMA });
      await threads.append("s1", [{ role: "tool", content: ODD, toolCallId: "c" }]);
      expect(await threads.load("s1")).toEqual([{ role: "tool", content: KEPT, toolCallId: "c" }]);
    });

    it("does not lose a task, a process or a society's work", () => {
      const connection = { connectionString: CONNECTION, schema: SCHEMA };
      const queue = createWorkQueue({ eventStore: createWorkQueuePostgresEventStore(connection) });
      queue.enqueue({ idempotencyKey: "k1", kind: "subtask", payload: { text: ODD } });
      queue.fail(queue.lease("w1")!.leaseId, ODD);
      const events = createWorkQueuePostgresEventStore(connection).load();
      expect(events[0]?.item.payload).toEqual({ text: KEPT });
      expect(events.at(-1)?.error).toBe(KEPT);

      const kernel = loadProcessKernel({
        snapshotStore: createAgentProcessKernelPostgresSnapshotStore(connection),
      });
      kernel.spawn({ id: "p1", kind: "worker", identity: { role: "worker", duty: ODD } });
      kernel.start("p1");
      expect(
        createAgentProcessKernelPostgresSnapshotStore(connection).loadSnapshot()?.processes[0]
          ?.identity.duty,
      ).toBe(KEPT);

      const society = createDurableSociety(
        createSocietyScheduler({ societyId: "s1" }),
        createSocietyPostgresStore(connection),
      );
      society.spawn({ process: { id: "m1", kind: "worker", societyId: "s1" }, capacity: 1 });
      society.admit("m1");
      society.assign({ id: "w1", description: ODD }, { memberId: "m1" });
      expect(
        JSON.stringify(
          loadDurableSociety({
            societyId: "s1",
            store: createSocietyPostgresStore(connection),
          }).snapshot(),
        ),
      ).toContain(JSON.stringify(KEPT).slice(1, -1));
    });
  },
);
