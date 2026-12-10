// The run → tracing project map on the Postgres run store (the SQLite one is projects/run-projects.ts): the table its migration
// makes (pinned by what the database holds, not by the migration's position), one project per run with the first tag winning,
// the reads a run list and a run start use, the per-project counts over live runs, and a project's removal. Database cases run
// only when OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped.
import { afterAll, describe, expect, it } from "vitest";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const schemas: string[] = [];
const stores: PostgresStudioRunStore[] = [];
afterAll(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.allSettled(schemas.splice(0).map((schema) => dropPostgresStudioRunStoreSchema(url!, schema)));
});

interface AdminClient { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
async function admin(text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  const specifier = "pg";
  const { default: pg } = await import(specifier) as { default: { Client: new (config: { connectionString: string }) => AdminClient } };
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}

async function open(label: string): Promise<{ store: PostgresStudioRunStore; schema: string }> {
  const schema = `omega_run_projects_${label}_${process.pid}`;
  schemas.push(schema);
  await dropPostgresStudioRunStoreSchema(url!, schema);
  const store = await createPostgresStudioRunStore(url!, { schema });
  stores.push(store);
  return { store, schema };
}

/** A run row with only what the table requires; `created_at` is the text the run index writes. */
async function runRow(schema: string, id: string, createdAt: string): Promise<void> {
  await admin(`INSERT INTO "${schema}".studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES ($1, 'wf', 'succeeded', 1, 'trace', $2, $2, $2, '{}', '{}', '[]', '[]')`, [id, createdAt]);
}

describe.skipIf(url === undefined || url === "")("postgres run store: the run → tracing project map (OMEGA_TEST_POSTGRES_URL)", () => {
  it("its migration makes studio_run_projects: run_id a byte-ordered text primary key, project_id text not null, indexed by project", async () => {
    const { schema } = await open("ddl");
    const columns = await admin(`SELECT column_name, data_type, is_nullable, collation_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'studio_run_projects' ORDER BY ordinal_position`, [schema]);
    expect(columns).toEqual([
      { column_name: "run_id", data_type: "text", is_nullable: "NO", collation_name: "C" },
      { column_name: "project_id", data_type: "text", is_nullable: "NO", collation_name: "C" }
    ]);
    const keys = await admin(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary`, [`"${schema}".studio_run_projects`]);
    expect(keys).toEqual([{ attname: "run_id" }]);
    const indexes = (await admin("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'studio_run_projects'", [schema])).map((row) => String(row.indexdef));
    expect(indexes.some((definition) => /\(project_id\)/.test(definition) && !/UNIQUE/.test(definition))).toBe(true);
    // No foreign key: a queued run's tag is written before its queued row, as on SQLite's write order, and the counts join live runs.
    expect(await admin(`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`, [`"${schema}".studio_run_projects`])).toEqual([]);
  });

  it("a run carries one project: the first tag wins, and projectOf, tagsOf and runIdsOf read it back", async () => {
    const { store } = await open("tags");
    const map = store.runProjects;
    await map.tag("run_a", "project_1");
    await map.tag("run_a", "project_2");
    await map.tag("run_b", "project_1");
    await map.tag("run_c", "project_2");
    expect(await map.projectOf("run_a")).toBe("project_1");
    expect(await map.projectOf("run_none")).toBeUndefined();
    expect([...(await map.tagsOf(["run_a", "run_b", "run_c"]))].sort()).toEqual([["run_a", "project_1"], ["run_b", "project_1"], ["run_c", "project_2"]]);
    expect([...(await map.runIdsOf("project_1"))].sort()).toEqual(["run_a", "run_b"]);
    expect([...(await map.runIdsOf("project_absent"))]).toEqual([]);
  });

  it("stats count each project's live tagged runs and give its newest run's created_at; a project with none is absent", async () => {
    const { store, schema } = await open("stats");
    const map = store.runProjects;
    await runRow(schema, "run_old", "2026-11-22T01:00:00.000Z");
    await runRow(schema, "run_new", "2026-11-22T10:00:00.000Z");
    await runRow(schema, "run_other", "2026-11-22T05:00:00.000Z");
    await map.tag("run_old", "project_1");
    await map.tag("run_new", "project_1");
    await map.tag("run_other", "project_2");
    // A tag whose run row is gone (or not written yet) is not counted.
    await map.tag("run_gone", "project_1");
    await map.tag("run_gone_2", "project_3");
    const stats = await map.stats(["project_1", "project_2", "project_3", "project_absent"]);
    expect(Object.fromEntries(stats)).toEqual({
      project_1: { runCount: 2, lastRunAt: "2026-11-22T10:00:00.000Z" },
      project_2: { runCount: 1, lastRunAt: "2026-11-22T05:00:00.000Z" }
    });
    expect((await map.stats([])).size).toBe(0);
  });

  it("removeProject deletes every one of that project's run tags, a run that never got a row included, and no other project's", async () => {
    const { store, schema } = await open("remove");
    const map = store.runProjects;
    await runRow(schema, "run_a", "2026-11-22T01:00:00.000Z");
    await map.tag("run_a", "project_1");
    await map.tag("run_never_written", "project_1");
    await map.tag("run_b", "project_2");
    await map.removeProject("project_1");
    expect(await admin(`SELECT run_id FROM "${schema}".studio_run_projects WHERE project_id = 'project_1'`)).toEqual([]);
    expect(await map.projectOf("run_a")).toBeUndefined();
    expect(await map.projectOf("run_b")).toBe("project_2");
    await map.removeProject("project_absent");
    expect([...(await map.tagsOf(["run_a", "run_b", "run_never_written"]))]).toEqual([["run_b", "project_2"]]);
  });

  it("tagsOf reads only the runs it is given", async () => {
    const { store } = await open("tagsof");
    const map = store.runProjects;
    await map.tag("run_a", "project_1");
    await map.tag("run_b", "project_1");
    await map.tag("run_c", "project_2");
    expect([...(await map.tagsOf(["run_a", "run_c", "run_none"]))].sort()).toEqual([["run_a", "project_1"], ["run_c", "project_2"]]);
    expect((await map.tagsOf([])).size).toBe(0);
  });

  it("a run's link and its project tag are one write: both are kept, or, when the tag cannot be written, neither", async () => {
    const { store, schema } = await open("linktag");
    const link = (runId: string) => ({ runId, threadId: null, entryId: "greet", createdAt: "2026-11-22T01:00:00.000Z" });
    await store.threads.recordRun(link("run_tagged"), { projectId: "project_1" });
    expect(await store.threads.linkOf("run_tagged")).toBeDefined();
    expect(await store.runProjects.projectOf("run_tagged")).toBe("project_1");
    await store.threads.recordRun(link("run_plain"));
    expect(await store.runProjects.projectOf("run_plain")).toBeUndefined();
    await admin(`ALTER TABLE "${schema}".studio_run_projects RENAME TO studio_run_projects_held`);
    try {
      await expect(store.threads.recordRun(link("run_refused"), { projectId: "project_1" })).rejects.toThrow(/Postgres run store could not/);
    } finally {
      await admin(`ALTER TABLE "${schema}".studio_run_projects_held RENAME TO studio_run_projects`);
    }
    expect(await store.threads.linkOf("run_refused")).toBeUndefined();
    expect(await store.runProjects.projectOf("run_refused")).toBeUndefined();
  });
});
