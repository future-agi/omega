// Half an emoji in one run's texts must not break the statements that read every run's texts as JSON. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it } from "vitest";
import { openPostgresPool, transaction } from "./postgres-connection.js";
import { catchUpRunEvents } from "./postgres-run-events.js";
import { insertQueuedRun, type QueuedRunRow } from "./postgres-run-index.js";
import {
  createPostgresStudioRunStore,
  dropPostgresStudioRunStoreSchema,
} from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const at = "2026-01-01T00:00:00.000Z";

describe.skipIf(url === undefined || url === "")(
  "half an emoji in a Studio run on Postgres (OMEGA_TEST_POSTGRES_URL)",
  () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    it("does not stop the delete of another run or the lookup of an agent's run", async () => {
      const schema = `omega_half_character_${String(process.pid)}`;
      cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
      const store = await createPostgresStudioRunStore(url!, { schema, max: 2 });
      cleanups.push(() => store.close());
      const pool = await openPostgresPool(url!, schema, 2);
      cleanups.push(() => pool.end());
      const workflow = { id: "w", name: "w", nodes: [], edges: [] };
      await transaction(pool, "record two runs", async (sql) => {
        for (const id of ["half", "other"]) {
          const input = { input: id === "half" ? "cut \ud83d" : "whole" };
          await insertQueuedRun(sql, {
            id,
            workflowId: "w",
            createdAt: at,
            workflow,
            input,
          } as unknown as QueuedRunRow);
        }
        await catchUpRunEvents(sql, "half", [
          {
            kind: "workflow.step.finished",
            step: { runtimeRunId: "agent-run", output: "cut \ud83d" },
          },
        ]);
      });
      expect(await store.events.workflowRunOfAgent("agent-run")).toBe("half");
      await store.deletion.deleteRun({ runId: "other", at, check: () => undefined });
      expect((await pool.query("SELECT id, input_json FROM studio_runs")).rows).toEqual([
        { id: "half", input_json: '{"input":"cut \ufffd"}' },
      ]);
    });

    it("does not stop the read of a waiting run's policy", async () => {
      const schema = `omega_half_notice_${String(process.pid)}`;
      cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
      const store = await createPostgresStudioRunStore(url!, {
        schema,
        max: 2,
        runEvents: { environment: "preview", revision: 1, directOrigins: ["https://example.com"] },
      });
      cleanups.push(() => store.close());
      const owner = { pid: 1, server: "s", attempt: "a" };
      const run = { id: "run", workflowId: "w", traceId: "", executionId: "e", createdAt: at };
      const workflow = { id: "w", name: "w", nodes: [], edges: [] };
      await store.index.start(
        {
          ...run,
          startedAt: at,
          workflow,
          input: { input: "x" },
          steps: [],
          checkpoints: [],
        } as never,
        owner,
      );
      await store.notices.setWebhook("run", {
        webhook: "https://example.com/hook",
        webhookContext: null,
      });
      const checkpoint = {
        id: "c1",
        runId: "run",
        workflowId: "w",
        superstep: 1,
        createdAt: at,
        state: { log: "cut \ud83d" },
        frontier: [],
        pending: [],
        output: null,
      };
      await store.index.settle("run", owner, "waiting", {
        steps: [],
        checkpoints: [checkpoint],
        at,
      } as never);
      expect((await store.policies.get("run"))?.runEvents).toMatchObject([
        { event: "run.waiting", state: "pending" },
      ]);
      expect((await store.notices.forRun("run"))[0]?.body).toContain('{"log":"cut \ufffd"}');
    });
  },
);
