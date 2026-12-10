// The run side of tracing projects: which project each run was recorded into. Projects themselves (names, stamps, scope) stay
// in the dev store's SQLite file (projects/store.ts); this map is kept beside the runs, so with a run store URL it is in Postgres
// (runs/postgres-run-projects.ts) and a project's counts join the runs there. A run's project is written once, when the run is
// accepted (threads/run-start.ts): a later tag leaves it in place.

import { STUDIO_PROJECT_PROTOCOL } from "@omega/studio-protocol";
import type { SqliteConnection } from "../store/sqlite.js";

/** A project's run count and its newest run's created_at. */
export interface StudioRunProjectStats { readonly runCount: number; readonly lastRunAt: string | null }

/** A store's run → project map. The SQLite map answers synchronously and the Postgres map with promises: callers await. */
export interface StudioRunProjectMap {
  /** Records a run into a project; a run that has one keeps it. */
  tag(runId: string, projectId: string): void | Promise<void>;
  projectOf(runId: string): string | undefined | Promise<string | undefined>;
  /** The project id of each of these runs that has one, one read: what a run list names for the runs it shows. */
  tagsOf(runIds: readonly string[]): Map<string, string> | Promise<Map<string, string>>;
  /** The runs recorded into a project. */
  runIdsOf(projectId: string): Set<string> | Promise<Set<string>>;
  /** Each listed project's live run count and newest run time; a project with no live run is absent. */
  stats(projectIds: readonly string[]): Map<string, StudioRunProjectStats> | Promise<Map<string, StudioRunProjectStats>>;
  /**
   * Removes a project's run tags and the stored answers of its keyed project writes (studio_write_keys rows whose answer is this
   * project's, see isProjectAnswer; a create's key stays without its answer, see isProjectCreateAnswer), in one transaction: the
   * purge calls it before the project row is deleted, so a failure here
   * leaves the row and its tags in place for the next sweep. Answers whether it removed them: false when it cannot commit on its own
   * (inside a keyed write's run store transaction), and the sweep then keeps the row taken for a later sweep.
   */
  removeProject(projectId: string): boolean | Promise<boolean>;
}

/** The SQLite map: every answer is synchronous. */
export interface SqliteRunProjectMap extends StudioRunProjectMap {
  tag(runId: string, projectId: string): void;
  projectOf(runId: string): string | undefined;
  tagsOf(runIds: readonly string[]): Map<string, string>;
  runIdsOf(projectId: string): Set<string>;
  stats(projectIds: readonly string[]): Map<string, StudioRunProjectStats>;
  removeProject(projectId: string): boolean;
}

/**
 * Whether a keyed write's stored answer (studio_write_keys.body_json) is this tracing project's: a project write's answer, which names
 * the project (createProject's `{ protocol, project }`, updateProject's and restoreProject's project, deleteProject's `{ protocol, id }`).
 * The purge removes these with the project, so no stored answer keeps its name or description.
 */
export function isProjectAnswer(bodyJson: unknown, projectId: string): boolean {
  if (typeof bodyJson !== "string") return false;
  let answer: unknown;
  try { answer = JSON.parse(bodyJson); } catch { return false; }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return false;
  const fields = answer as Record<string, unknown>;
  if (!Object.hasOwn(fields, "protocol") || fields.protocol !== STUDIO_PROJECT_PROTOCOL) return false;
  if (Object.hasOwn(fields, "id") && fields.id === projectId) return true;
  const project = Object.hasOwn(fields, "project") ? fields.project : undefined;
  return typeof project === "object" && project !== null && Object.hasOwn(project, "id") && (project as Record<string, unknown>).id === projectId;
}

/**
 * Whether a stored project answer is a create's (`{ protocol, project }`). The purge keeps a create's key without its answer (status
 * kept, body and receipt cleared), so a retry with the key is refused (write-keys.ts begin) instead of creating the project again;
 * the other project writes' keys are removed, and a retry of one answers as for a missing project.
 */
export function isProjectCreateAnswer(bodyJson: unknown): boolean {
  if (typeof bodyJson !== "string") return false;
  try {
    const answer: unknown = JSON.parse(bodyJson);
    return typeof answer === "object" && answer !== null && !Array.isArray(answer) && Object.hasOwn(answer, "project");
  } catch { return false; }
}

/**
 * Removes the stored answers that are this project's on the SQLite file (studio_write_keys), keeping a create's key without its
 * answer (isProjectCreateAnswer): a LIKE on the id narrows the rows, isProjectAnswer decides. The caller holds the write transaction.
 */
export function sqliteRemoveProjectAnswers(db: SqliteConnection, projectId: string): void {
  const rows = db.prepare("SELECT key, body_json FROM studio_write_keys WHERE body_json LIKE ? ESCAPE '\\'").all(`%${likePattern(projectId)}%`)
    .filter((row) => isProjectAnswer(Object.hasOwn(row, "body_json") ? row.body_json : null, projectId));
  for (const row of rows) {
    db.prepare(isProjectCreateAnswer(row.body_json) ? "UPDATE studio_write_keys SET body_json = NULL, receipt_id = NULL WHERE key = ?" : "DELETE FROM studio_write_keys WHERE key = ?")
      .run(text(row, "key"));
  }
}

/** A LIKE pattern that matches `value` literally (backslash escapes). */
export const likePattern = (value: string): string => value.replace(/[\\%_]/g, (character) => `\\${character}`);

/** Run ids per tagsOf statement on SQLite (its bound-parameter limit is 999 on older builds). */
const TAG_READ_SLICE = 500;

const text = (row: Record<string, unknown>, name: string): string => String(Object.hasOwn(row, name) ? row[name] : "");
const nullable = (row: Record<string, unknown>, name: string): string | null => Object.hasOwn(row, name) && row[name] !== null ? String(row[name]) : null;

/** The map on the dev store's own SQLite file (studio_run_projects, made by setupTracingProjectSchema). */
export function sqliteRunProjectMap(db: SqliteConnection): SqliteRunProjectMap {
  return {
    tag(runId, projectId) {
      db.prepare("INSERT INTO studio_run_projects(run_id, project_id) VALUES (?, ?) ON CONFLICT(run_id) DO NOTHING").run(runId, projectId);
    },
    projectOf(runId) {
      const row = db.prepare("SELECT project_id FROM studio_run_projects WHERE run_id = ?").get(runId);
      return row === undefined ? undefined : text(row, "project_id");
    },
    tagsOf(runIds) {
      const found = new Map<string, string>();
      // In slices, so a long run list stays under SQLite's bound-parameter limit.
      for (let start = 0; start < runIds.length; start += TAG_READ_SLICE) {
        const ids = runIds.slice(start, start + TAG_READ_SLICE);
        for (const row of db.prepare(`SELECT run_id, project_id FROM studio_run_projects WHERE run_id IN (${ids.map(() => "?").join(", ")})`).all(...ids)) {
          found.set(text(row, "run_id"), text(row, "project_id"));
        }
      }
      return found;
    },
    runIdsOf(projectId) {
      return new Set(db.prepare("SELECT run_id FROM studio_run_projects WHERE project_id = ?").all(projectId).map((row) => text(row, "run_id")));
    },
    stats(ids) {
      const found = new Map<string, StudioRunProjectStats>();
      if (ids.length === 0) return found;
      const rows = db.prepare(`SELECT p.project_id AS id, COUNT(*) AS n, MAX(r.created_at) AS last FROM studio_run_projects p JOIN studio_runs r ON r.id = p.run_id WHERE p.project_id IN (${ids.map(() => "?").join(", ")}) GROUP BY p.project_id`).all(...ids);
      for (const row of rows) found.set(text(row, "id"), { runCount: Number(Object.hasOwn(row, "n") ? row.n : 0), lastRunAt: nullable(row, "last") });
      return found;
    },
    // The tags go with the project row (studio_run_projects.project_id references it ON DELETE CASCADE), and the purge removes this
    // file's keyed answers in the same SQLite transaction (projects/store.ts sweep).
    removeProject() { return true; }
  };
}
