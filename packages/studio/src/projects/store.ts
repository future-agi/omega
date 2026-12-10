import { createId } from "@omega/core";
import { STUDIO_PROJECT_PROTOCOL, StudioProtocolError, type StudioTracingProject } from "@omega/studio-protocol";
import { changes, sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { stampCovers } from "../presets/store.js";
import { sqliteRemoveProjectAnswers, type StudioRunProjectStats } from "./run-projects.js";

/** The authorization scope a caller's reads carry (omega serve): undefined, or the front's empty scope, is unrestricted. */
export type TracingProjectScope = Readonly<Record<string, string>> | undefined;

const text = (row: Record<string, unknown>, name: string): string => String(Object.hasOwn(row, name) ? row[name] : "");
const nullable = (row: Record<string, unknown>, name: string): string | null => Object.hasOwn(row, name) && row[name] !== null ? String(row[name]) : null;

/** A tracing project as stored: the reply minus the counts, which come from the run tags. */
export type StoredTracingProject = Omit<StudioTracingProject, "runCount" | "lastRunAt">;
/** The position a page ended at: the newest-first order is created_at, then insertion order. */
export interface TracingProjectPosition { readonly createdAt: string; readonly position: number }

/**
 * Tracing projects and the tag that records a run into one (an additive part of the store schema: setupStudioSchema calls this).
 * A run carries at most one project, and deleting a run removes its tag. Deleting a project marks it deleted (deleted_at) and keeps its
 * runs' tags, so a restore within PROJECT_RESTORE_MS brings them back; every live read skips a deleted project. Once the window has
 * passed, the sweep (studioTracingProjects(...).sweep) removes the row and its runs' tags: purged_at marks a row the sweep has taken
 * (its name, description and actor already blanked), which no read and no restore follows, until its tags and then the row are gone.
 */
export function setupTracingProjectSchema(db: SqliteConnection): void {
  // stamp_json is the authorization decision's stamp (omega serve); a project with none is unstamped, shown only to unscoped callers.
  // stamp_key is its canonical form ('' for unstamped): a project name is unique within one stamp key, not across scopes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      stamp_json TEXT,
      stamp_key TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS studio_run_projects (
      run_id TEXT PRIMARY KEY REFERENCES studio_runs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS studio_run_projects_by_project ON studio_run_projects (project_id);
  `);
  let columns = new Set(db.prepare("PRAGMA table_info(studio_projects)").all().map((column) => String(column.name)));
  if (!columns.has("stamp_json")) {
    db.exec("ALTER TABLE studio_projects ADD COLUMN stamp_json TEXT");
    columns = new Set([...columns, "stamp_json"]);
  }
  // A store made before stamps has neither column, and one made before per-scope names keeps the table-wide UNIQUE on name (which only a
  // rebuild drops). The rebuild keeps every row and its position, and the run tags: dropping the old table cascades into them, so they are copied aside.
  const definition = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'studio_projects'").get()?.sql ?? "");
  if (!columns.has("stamp_key") || /\bUNIQUE\b/i.test(definition)) {
    db.exec("DROP TABLE IF EXISTS temp.studio_run_projects_kept; CREATE TEMP TABLE studio_run_projects_kept AS SELECT run_id, project_id FROM studio_run_projects");
    db.exec(`
      CREATE TABLE studio_projects_rebuilt (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        stamp_json TEXT,
        stamp_key TEXT NOT NULL DEFAULT ''
      )
    `);
    const insert = db.prepare("INSERT INTO studio_projects_rebuilt(rowid, id, name, description, actor, created_at, stamp_json, stamp_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const row of db.prepare("SELECT rowid AS position, id, name, description, actor, created_at, stamp_json FROM studio_projects ORDER BY rowid").all()) {
      insert.run(Number(row.position), text(row, "id"), text(row, "name"), nullable(row, "description"), text(row, "actor"), text(row, "created_at"), nullable(row, "stamp_json"), stampKeyOf(nullable(row, "stamp_json")));
    }
    db.exec("DROP TABLE studio_projects; ALTER TABLE studio_projects_rebuilt RENAME TO studio_projects");
    db.exec("INSERT INTO studio_run_projects(run_id, project_id) SELECT run_id, project_id FROM studio_run_projects_kept; DROP TABLE temp.studio_run_projects_kept");
  }
  const present = new Set(db.prepare("PRAGMA table_info(studio_projects)").all().map((column) => String(column.name)));
  if (!present.has("deleted_at")) db.exec("ALTER TABLE studio_projects ADD COLUMN deleted_at TEXT");
  if (!present.has("purged_at")) db.exec("ALTER TABLE studio_projects ADD COLUMN purged_at TEXT");
  // A name is unique per scope among live projects only: a deleted one leaves its name free (a restore then answers project_exists).
  db.exec(`
    CREATE INDEX IF NOT EXISTS studio_projects_by_created ON studio_projects (created_at);
    DROP INDEX IF EXISTS studio_projects_name_per_scope;
    CREATE UNIQUE INDEX IF NOT EXISTS studio_projects_live_name_per_scope ON studio_projects (stamp_key, name) WHERE deleted_at IS NULL;
  `);
}

/** A stamp's canonical form, the scope part of a project name's uniqueness: keys sorted, '' for none (unstamped is one shared value). */
export function stampKeyOf(stampJson: string | Readonly<Record<string, string>> | null | undefined): string {
  if (stampJson === null || stampJson === undefined) return "";
  let stamp: unknown = stampJson;
  if (typeof stampJson === "string") { try { stamp = JSON.parse(stampJson); } catch { return stampJson; } }
  if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) return typeof stampJson === "string" ? stampJson : "";
  // Stringify primitives only (a stamp's values are strings), so no toJSON is looked up on a container.
  const text = (value: unknown): string => JSON.stringify(typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null ? value : String(value));
  return `[${Object.entries(stamp).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => `[${text(key)},${text(value)}]`).join(",")}]`;
}

/** How long a deleted project can be restored; after it the sweep removes the project and its runs' tags. */
export const PROJECT_RESTORE_MS = 10 * 60_000;

/** The oldest deleted_at still in the window at `now`: a project deleted at the cutoff or later is restorable, an earlier one is purged. */
const windowCutoff = (now: number): string => new Date(now - PROJECT_RESTORE_MS).toISOString();

const stored = (row: Record<string, unknown>): StoredTracingProject => ({
  protocol: STUDIO_PROJECT_PROTOCOL, id: text(row, "id"), name: text(row, "name"), description: nullable(row, "description"), createdAt: text(row, "created_at"), actor: text(row, "actor")
});
const exists = (name: string) => new StudioProtocolError("project_exists", `A tracing project named ${name} already exists.`, 409);
const taken = (error: unknown): boolean => error instanceof Error && /UNIQUE constraint failed: studio_projects\.stamp_key, studio_projects\.name/.test(error.message);

/**
 * The projects (this store's SQLite file) and, through the store's run → project map (projects/run-projects.ts), which runs are in
 * them: the map is kept beside the runs, so with a run store URL it is in Postgres. The run side answers with a promise or a value;
 * callers await it.
 */
export function studioTracingProjects(store: StudioDevStore) {
  const db = store.sqlite;
  const runs = store.runProjects;
  return {
    /** `stamp` is the authorization decision's (omega serve), never taken from a request body; absent when none. */
    create(input: { name: string; description: string | null; actor: string; stamp?: Readonly<Record<string, string>> | undefined }): StoredTracingProject {
      const { stamp, ...fields } = input;
      const project = { id: createId("project"), createdAt: new Date().toISOString(), ...fields };
      try {
        db.prepare("INSERT INTO studio_projects(id, name, description, actor, created_at, stamp_json, stamp_key) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(project.id, project.name, project.description, project.actor, project.createdAt, stamp === undefined ? null : JSON.stringify(stamp), stampKeyOf(stamp));
      } catch (error) {
        if (taken(error)) throw exists(project.name);
        throw error;
      }
      return stored({ id: project.id, name: project.name, description: project.description, actor: project.actor, created_at: project.createdAt });
    },
    get(id: string): StoredTracingProject | undefined {
      const row = db.prepare("SELECT id, name, description, actor, created_at FROM studio_projects WHERE id = ? AND deleted_at IS NULL").get(id);
      return row === undefined ? undefined : stored(row);
    },
    /** Whether the project is in the scope (always without one); a missing or unstamped project is in none. */
    covered(id: string, scope: TracingProjectScope): boolean {
      if (scope === undefined || Object.keys(scope).length === 0) return true;
      const row = db.prepare("SELECT stamp_json FROM studio_projects WHERE id = ? AND deleted_at IS NULL").get(id);
      return row !== undefined && stampCovers(row.stamp_json, scope);
    },
    /** A deleted project in the scope, by id: what a run list names for a run that was recorded into it. */
    deletedCovered(id: string, scope: TracingProjectScope): { readonly id: string; readonly name: string } | undefined {
      // Only within the window: a project past it reads as none even before a sweep has removed it.
      const row = db.prepare("SELECT id, name, stamp_json FROM studio_projects WHERE id = ? AND deleted_at IS NOT NULL AND purged_at IS NULL AND deleted_at >= ?").get(id, windowCutoff(Date.now()));
      return row === undefined || !stampCovers(row.stamp_json, scope) ? undefined : { id: text(row, "id"), name: text(row, "name") };
    },
    /** The project in the scope, or undefined: another scope's, an unstamped one and a missing one are the same answer. */
    getCovered(id: string, scope: TracingProjectScope): StoredTracingProject | undefined {
      return this.covered(id, scope) ? this.get(id) : undefined;
    },
    /**
     * The project a run request names: an id first, then an exact name among the projects the caller covers (another scope's project of the
     * same name is not a candidate). Without a scope an unstamped project wins over a stamped one of the same name, then the oldest.
     */
    resolve(reference: string, scope?: TracingProjectScope): StoredTracingProject | undefined {
      const byId = db.prepare("SELECT id, name, description, actor, created_at, stamp_json FROM studio_projects WHERE id = ? AND deleted_at IS NULL").get(reference);
      if (byId !== undefined && stampCovers(byId.stamp_json, scope)) return stored(byId);
      const named = db.prepare("SELECT id, name, description, actor, created_at, stamp_json FROM studio_projects WHERE name = ? AND deleted_at IS NULL ORDER BY (stamp_key = '') DESC, rowid").all(reference);
      const row = named.find((candidate) => stampCovers(candidate.stamp_json, scope));
      return row === undefined ? undefined : stored(row);
    },
    /** One page, newest first (ties by insertion order): `after` is the position the previous page ended at. */
    page(options: { limit: number; after?: TracingProjectPosition; scope?: TracingProjectScope }): { items: StoredTracingProject[]; last: TracingProjectPosition | undefined; more: boolean } {
      const scope = Object.hasOwn(options, "scope") ? options.scope : undefined;
      const scoped = scope !== undefined && Object.keys(scope).length > 0;
      const found = db.prepare(`SELECT rowid AS position, id, name, description, actor, created_at, stamp_json FROM studio_projects WHERE deleted_at IS NULL${options.after === undefined ? "" : " AND (created_at < ? OR (created_at = ? AND rowid < ?))"} ORDER BY created_at DESC, rowid DESC${scoped ? "" : " LIMIT ?"}`)
        .all(...(options.after === undefined ? [] : [options.after.createdAt, options.after.createdAt, options.after.position]), ...(scoped ? [] : [options.limit + 1]));
      // A scoped page keeps only the projects stamped into the scope, in the same order, so its cursor and `more` count those alone.
      const rows = scoped ? found.filter((row) => stampCovers(row.stamp_json, scope)).slice(0, options.limit + 1) : found;
      const shown = rows.slice(0, options.limit), end = shown.at(-1);
      return {
        items: shown.map(stored), more: rows.length > options.limit,
        last: end === undefined ? undefined : { createdAt: text(end, "created_at"), position: Number(Object.hasOwn(end, "position") ? end.position : 0) }
      };
    },
    update(id: string, change: { name?: string; description?: string | null }): StoredTracingProject | undefined {
      const current = this.get(id);
      if (current === undefined) return undefined;
      const name = change.name ?? current.name, description = Object.hasOwn(change, "description") ? change.description ?? null : current.description;
      try { db.prepare("UPDATE studio_projects SET name = ?, description = ? WHERE id = ? AND deleted_at IS NULL").run(name, description, id); } catch (error) {
        if (taken(error)) throw exists(name);
        throw error;
      }
      return { ...current, name, description };
    },
    /**
     * Marks the project deleted; its runs stay and keep their tags, which no live read follows. Answers the end of the restore window,
     * or undefined when there is no live project with this id.
     */
    remove(id: string): { readonly restoreUntil: string } | undefined {
      const now = Date.now();
      if (changes(db.prepare("UPDATE studio_projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(new Date(now).toISOString(), id)) === 0) return undefined;
      return { restoreUntil: new Date(now + PROJECT_RESTORE_MS).toISOString() };
    },
    /**
     * Brings back a project deleted within PROJECT_RESTORE_MS, in the scope, with its runs (their tags were kept). Undefined when there is none
     * such; project_exists (409) when a live project took its name meanwhile.
     */
    restore(id: string, scope: TracingProjectScope): StoredTracingProject | undefined {
      const cutoff = windowCutoff(Date.now());
      // One statement decides it against the sweep: a row the sweep has taken (purged_at) or one past the window is not restored, and a
      // restored row is live, which the sweep never takes. Its tags were kept, so the project comes back whole or answers as missing.
      const window = "id = ? AND deleted_at IS NOT NULL AND purged_at IS NULL AND deleted_at >= ?";
      const row = db.prepare(`SELECT id, name, stamp_json FROM studio_projects WHERE ${window}`).get(id, cutoff);
      if (row === undefined || !stampCovers(row.stamp_json, scope)) return undefined;
      try {
        if (changes(db.prepare(`UPDATE studio_projects SET deleted_at = NULL WHERE ${window}`).run(id, cutoff)) === 0) return undefined;
      } catch (error) {
        if (taken(error)) throw exists(text(row, "name"));
        throw error;
      }
      return this.get(id);
    },
    /**
     * Removes every project whose restore window has passed at `now`, with its runs' tags; answers how many it removed. Idempotent: a
     * second sweep finds nothing. First one SQLite transaction takes the rows (purged_at set, name, description and actor blanked), so
     * from then on no read names them and no restore brings them back; then each taken row's tags are removed (with a run store URL, one
     * Postgres statement), and only then the row (on the SQLite file the tags go with it, ON DELETE CASCADE). A failure after the take
     * leaves the row taken, and the next sweep finishes it: a tag never outlives its row.
     */
    async sweep(now: number = Date.now()): Promise<number> {
      // A read first: with no project past its window and none left taken, the sweep takes no write lock (it runs on every run list).
      const due = db.prepare("SELECT 1 AS due FROM studio_projects WHERE deleted_at IS NOT NULL AND (purged_at IS NOT NULL OR deleted_at < ?) LIMIT 1").get(windowCutoff(now));
      if (due === undefined) return 0;
      const claimed = sqliteWrite(db, () => {
        db.prepare("UPDATE studio_projects SET purged_at = ?, name = '', description = NULL, actor = '' WHERE deleted_at IS NOT NULL AND purged_at IS NULL AND deleted_at < ?")
          .run(new Date(now).toISOString(), windowCutoff(now));
        const ids = db.prepare("SELECT id FROM studio_projects WHERE purged_at IS NOT NULL ORDER BY rowid").all().map((row) => text(row, "id"));
        // The stored answers of the projects' keyed writes on this file (they carry the name and description) go in this transaction;
        // a create's key stays without its answer, so a retry with it is refused rather than creating the project again.
        for (const id of ids) sqliteRemoveProjectAnswers(db, id);
        // On the SQLite file the tags are in this same file: the rows and their tags go in this one transaction.
        if (!store.runStoreExternal) for (const id of ids) db.prepare("DELETE FROM studio_projects WHERE id = ? AND purged_at IS NOT NULL").run(id);
        return ids;
      });
      if (!store.runStoreExternal) return claimed.length;
      let removed = 0;
      for (const id of claimed) {
        // Inside a keyed write's run store transaction the tags are left for a sweep outside one: the row stays taken until then.
        // A failure for one project leaves its row taken for the next sweep and does not stop the rest.
        try {
          if (!await runs.removeProject(id)) continue;
        } catch (error) {
          console.warn("studio_project_purge_failed", { projectId: id, error: error instanceof Error ? error.name : typeof error });
          continue;
        }
        removed += changes(db.prepare("DELETE FROM studio_projects WHERE id = ? AND purged_at IS NOT NULL").run(id));
      }
      return removed;
    },
    /** Records a run into a project (a run has one: a later tag leaves the first in place). */
    tag(runId: string, projectId: string): void | Promise<void> { return runs.tag(runId, projectId); },
    projectOf(runId: string): string | undefined | Promise<string | undefined> { return runs.projectOf(runId); },
    /** The project id of each of these runs that has one, one read: what a run list names for the runs it shows. */
    tagsOf(runIds: readonly string[]): Map<string, string> | Promise<Map<string, string>> { return runs.tagsOf(runIds); },
    /** The runs recorded into a project. */
    runIdsOf(projectId: string): Set<string> | Promise<Set<string>> { return runs.runIdsOf(projectId); },
    /** Each listed project's run count and newest run time: one grouped query for the page. */
    stats(ids: readonly string[]): Map<string, StudioRunProjectStats> | Promise<Map<string, StudioRunProjectStats>> { return runs.stats(ids); }
  };
}
