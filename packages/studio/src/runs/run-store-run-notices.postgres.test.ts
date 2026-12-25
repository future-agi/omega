// The run notice contract against the Postgres store, on one database schema per case. It runs only when
// OMEGA_TEST_POSTGRES_URL names a database; without it the suite is reported skipped, never green. The URL is never printed.
import { afterAll, describe, expect, it } from "vitest";
import { runStoreRunNoticeContract } from "../../fixtures/run-store-contract-run-notices.js";
import { AT, checkpoint, owner, started } from "../../fixtures/run-store-contract-support.js";
import { postgresAdmin } from "./postgres-connection.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;

describe.skipIf(url === undefined || url === "")("postgres run notices (OMEGA_TEST_POSTGRES_URL)", () => {
  runStoreRunNoticeContract("postgres", async (schema, runEvents) => {
    const store = await createPostgresStudioRunStore(url!, { schema, max: 4, ...(runEvents === undefined ? {} : { runEvents }) } as never);
    return { store, close: () => store.close(), setWebhook: (runId, webhook) => (store.notices as unknown as { setWebhook(id: string, w: unknown): Promise<void> }).setWebhook(runId, webhook),
      askedRuns: store.askedRuns, setLineage: (runId, lineage) => store.lineage.record(runId, lineage) };
  }, {
    location: async () => {
      const schema = `omega_run_notices_${process.pid}_${String(cases += 1)}`;
      return { location: schema, cleanup: () => dropPostgresStudioRunStoreSchema(url!, schema) };
    }
  });
});

describe.skipIf(url === undefined || url === "")("postgres run notices: the settle and its notice are one transaction (OMEGA_TEST_POSTGRES_URL)", () => {
  const schema = `omega_run_notices_atomic_${process.pid}`;
  afterAll(async () => { await dropPostgresStudioRunStoreSchema(url!, schema); });

  it("a settle whose notice cannot be stored rolls back: the run stays running and no notice is queued", async () => {
    const store = await createPostgresStudioRunStore(url!, { schema, max: 4, runEvents: { environment: "production", revision: 3 } } as never);
    try {
      const run = started("atomic");
      await store.index.start(run, owner("a1"));
      // The notice table refuses every insert, as a full disk or a revoked privilege would.
      await postgresAdmin(url!, `CREATE FUNCTION "${schema}".refuse_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'notice refused'; END $$;
        CREATE TRIGGER refuse_notice BEFORE INSERT ON "${schema}".studio_run_notices FOR EACH ROW EXECUTE FUNCTION "${schema}".refuse_notice()`, "refuse notices");
      await expect(store.index.settle("atomic", owner("a1"), "succeeded", { steps: [], checkpoints: [checkpoint("c1")], at: AT })).rejects.toThrow();
      expect((await store.index.get("atomic"))?.status).toBe("running");
      expect((await store.index.get("atomic"))?.owner?.attempt).toBe("a1");
      expect(await store.notices.forRun("atomic")).toEqual([]);
      // With the refusal lifted the same settle goes through with its notice.
      await postgresAdmin(url!, `DROP TRIGGER refuse_notice ON "${schema}".studio_run_notices`, "lift the refusal");
      await store.index.settle("atomic", owner("a1"), "succeeded", { steps: [], checkpoints: [checkpoint("c1")], at: AT });
      expect((await store.index.get("atomic"))?.status).toBe("succeeded");
      expect((await store.notices.forRun("atomic")).map((row) => row.kind)).toEqual(["end"]);
    } finally {
      await store.close();
    }
  });
});
