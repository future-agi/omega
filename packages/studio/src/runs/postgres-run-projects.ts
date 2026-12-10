// The run → tracing project map on the Postgres run store (projects/run-projects.ts is the SQLite one, statement for statement):
// beside studio_runs in the same schema, so a project's counts join the runs that are there. The projects themselves stay in the
// dev store's SQLite file, so there is no foreign key to them, and none to studio_runs either: a queued run's tag is written before
// its queued row (runs/schedule.ts records first), and the counts join live runs, so a tag whose run is gone is never counted.
// Ids are `text COLLATE "C"`, compared and ordered byte-wise as in SQLite.

import { isProjectAnswer, isProjectCreateAnswer, likePattern, type StudioRunProjectMap, type StudioRunProjectStats } from "../projects/run-projects.js";
import { inAmbientTransaction, query, transaction, type PostgresPool } from "./postgres-connection.js";

/** The run store migration that makes the map's table. */
export const RUN_PROJECTS_MIGRATION = `CREATE TABLE studio_run_projects (
     run_id text COLLATE "C" PRIMARY KEY,
     project_id text COLLATE "C" NOT NULL
   );
   CREATE INDEX studio_run_projects_by_project ON studio_run_projects (project_id);`;

export class PostgresStudioRunProjectMap implements StudioRunProjectMap {
  constructor(private readonly pool: PostgresPool) {}

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  async tag(runId: string, projectId: string): Promise<void> {
    await this.sql("record a run into a project", "INSERT INTO studio_run_projects (run_id, project_id) VALUES ($1, $2) ON CONFLICT (run_id) DO NOTHING", [runId, projectId]);
  }

  async projectOf(runId: string): Promise<string | undefined> {
    const row = (await this.sql("read a run's project", "SELECT project_id FROM studio_run_projects WHERE run_id = $1", [runId])).rows[0];
    return row === undefined ? undefined : String(row.project_id);
  }

  async tagsOf(runIds: readonly string[]): Promise<Map<string, string>> {
    if (runIds.length === 0) return new Map();
    const rows = (await this.sql("list the runs' projects", "SELECT run_id, project_id FROM studio_run_projects WHERE run_id = ANY($1::text[])", [[...runIds]])).rows;
    return new Map(rows.map((row) => [String(row.run_id), String(row.project_id)]));
  }

  async runIdsOf(projectId: string): Promise<Set<string>> {
    const rows = (await this.sql("list a project's runs", "SELECT run_id FROM studio_run_projects WHERE project_id = $1", [projectId])).rows;
    return new Set(rows.map((row) => String(row.run_id)));
  }

  async stats(ids: readonly string[]): Promise<Map<string, StudioRunProjectStats>> {
    const found = new Map<string, StudioRunProjectStats>();
    if (ids.length === 0) return found;
    // created_at is the text the SQLite store writes (postgres-schema.ts), so its byte-wise MAX is SQLite's.
    const rows = (await this.sql("count the projects' runs", `SELECT p.project_id AS id, COUNT(*) AS n, MAX(r.created_at COLLATE "C") AS last
      FROM studio_run_projects p JOIN studio_runs r ON r.id = p.run_id COLLATE "C" WHERE p.project_id = ANY($1::text[]) GROUP BY p.project_id`, [[...ids]])).rows;
    for (const row of rows) found.set(String(row.id), { runCount: Number(row.n), lastRunAt: row.last === null || row.last === undefined ? null : String(row.last) });
    return found;
  }

  /**
   * The project's run tags and its keyed project writes' stored answers (studio_write_keys, beside the runs), in one transaction of
   * their own; answers false, removing nothing, inside a keyed write's ambient transaction, whose rollback would bring them back
   * after the project row is gone (the sweep then leaves the row taken for a later sweep).
   */
  async removeProject(projectId: string): Promise<boolean> {
    if (inAmbientTransaction(this.pool)) return false;
    await transaction(this.pool, "remove a project's run tags and keyed answers", async (sql) => {
      await sql("DELETE FROM studio_run_projects WHERE project_id = $1", [projectId]);
      const found = (await sql("SELECT key, body_json FROM studio_write_keys WHERE body_json LIKE $1", [`%${likePattern(projectId)}%`])).rows;
      const answers = found.filter((row) => isProjectAnswer(row.body_json, projectId));
      // A create's key stays without its answer (projects/run-projects.ts isProjectCreateAnswer); the others go.
      const created = answers.filter((row) => isProjectCreateAnswer(row.body_json)).map((row) => String(row.key));
      const keys = answers.filter((row) => !isProjectCreateAnswer(row.body_json)).map((row) => String(row.key));
      if (created.length > 0) await sql("UPDATE studio_write_keys SET body_json = NULL, receipt_id = NULL WHERE key = ANY($1::text[])", [created]);
      if (keys.length > 0) await sql("DELETE FROM studio_write_keys WHERE key = ANY($1::text[])", [keys]);
    });
    return true;
  }
}
