// The earlier checkpoints of a long run on the Postgres store (fixtures/run-checkpoint-rows-contract.ts), and that a release
// from before their table can still open the database. It runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { describe, expect, it } from "vitest";
import type { AgentWorkflowCheckpoint } from "@omega/core";
import {
  runCheckpointRowsContract,
  type CheckpointRowsStore,
} from "../../fixtures/run-checkpoint-rows-contract.js";
import { openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import {
  createPostgresStudioRunStore,
  dropPostgresStudioRunStoreSchema,
} from "./postgres-run-store.js";
import { POSTGRES_RUN_STORE_SCHEMA_VERSION } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;

async function open(): Promise<
  CheckpointRowsStore & { readonly pool: PostgresPool; readonly schema: string }
> {
  const schema = `omega_checkpoint_rows_${process.pid}_${String((cases += 1))}`;
  const first = await createPostgresStudioRunStore(url!, { schema, max: 4 });
  const second = await createPostgresStudioRunStore(url!, { schema, max: 4 });
  const pool = await openPostgresPool(url!, schema, 1);
  return {
    pool,
    schema,
    a: first,
    b: second,
    inRow: async (runId) => {
      const row = (
        await pool.query(
          "SELECT checkpoints_json, last_checkpoint_id FROM studio_runs WHERE id = $1",
          [runId],
        )
      ).rows[0] as unknown as { checkpoints_json: string; last_checkpoint_id: string | null };
      return {
        checkpoints: JSON.parse(row.checkpoints_json) as AgentWorkflowCheckpoint[],
        lastCheckpointId: row.last_checkpoint_id,
      };
    },
    writeRow: async (runId, checkpoints) => {
      await pool.query(
        "UPDATE studio_runs SET checkpoints_json = $1, last_checkpoint_id = $2 WHERE id = $3",
        [JSON.stringify(checkpoints), checkpoints.at(-1)?.id ?? null, runId],
      );
    },
    damage: async (runId) => {
      await pool.query("UPDATE studio_runs SET steps_json = '[{' WHERE id = $1", [runId]);
    },
    deleteRow: async (runId) => {
      await pool.query("DELETE FROM studio_runs WHERE id = $1", [runId]);
    },
    rows: async (runId) =>
      (
        await pool.query(
          "SELECT seq, checkpoint_json AS json FROM studio_run_checkpoints WHERE run_id = $1 ORDER BY seq",
          [runId],
        )
      ).rows as unknown as { seq: number; json: string }[],
    close: async () => {
      await pool.end();
      await second.close();
      await first.close();
      await dropPostgresStudioRunStoreSchema(url!, schema);
    },
  };
}

describe.skipIf(url === undefined || url === "")(
  "postgres checkpoint rows (OMEGA_TEST_POSTGRES_URL)",
  () => {
    runCheckpointRowsContract("postgres", open);

    it("the table is no numbered migration, and a database without it gets it at the next open", async () => {
      const store = await open();
      try {
        const version = async () =>
          Number(
            (await store.pool.query("SELECT MAX(version) AS version FROM studio_schema_migrations"))
              .rows[0]!.version,
          );
        expect(await version()).toBe(POSTGRES_RUN_STORE_SCHEMA_VERSION);
        expect(POSTGRES_RUN_STORE_SCHEMA_VERSION).toBe(18);
        await store.pool.query("DROP TABLE studio_run_checkpoints");
        await (await createPostgresStudioRunStore(url!, { schema: store.schema, max: 1 })).close();
        expect(await store.rows("none")).toEqual([]);
        expect(await version()).toBe(18);
      } finally {
        await store.close();
      }
    });
  },
);
