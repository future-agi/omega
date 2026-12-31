import { StudioEvaluatorError, StudioProtocolError, studioEvaluatorJudgeKey, type StudioEvaluatorCreateRequest, type StudioEvaluatorList, type StudioEvaluatorVersion } from "@omega/studio-protocol";
import { datasetScopeKey, UNSTAMPED_DATASET_KEY, type StudioDatasetScope } from "../datasets/scope.js";
import type { StudioDatasetAccess } from "../datasets/store.js";
import { judgeParamsProblem } from "../experiments/evaluators.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { changes, sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";

type Row = Record<string, unknown>;
const own = (row: Row, key: string): unknown => Object.hasOwn(row, key) ? row[key] : undefined;
const missing = (name: string) => new StudioEvaluatorError("evaluator_not_found", "$.name", `No evaluator is named ${JSON.stringify(name)}`);
const ownAccess = (access: StudioDatasetAccess, field: "scope" | "stamp"): StudioDatasetScope => (Object.hasOwn(access, field) ? access[field] : undefined);
const stampCovers = (stamp: StudioDatasetScope, scope: StudioDatasetScope): boolean =>
  scope === undefined || Object.entries(scope).every(([key, value]) => stamp !== undefined && Object.hasOwn(stamp, key) && stamp[key] === value);

function writeScopeKey(access: StudioDatasetAccess): string {
  const scope = ownAccess(access, "scope");
  const stamp = ownAccess(access, "stamp");
  const scoped = scope !== undefined && Object.keys(scope).length > 0;
  if (scoped && !stampCovers(stamp, scope)) {
    throw new StudioProtocolError("invalid_request", "A scoped caller's new evaluator must be stamped for its scope; nothing was written.", 403);
  }
  return scoped ? datasetScopeKey(scope) : datasetScopeKey(stamp);
}

function view(row: Row): StudioEvaluatorVersion {
  const description = own(row, "description");
  return { name: String(own(row, "name")), version: Number(own(row, "version")),
    judge: JSON.parse(String(own(row, "judge_json"))) as StudioEvaluatorVersion["judge"], createdAt: String(own(row, "created_at")),
    ...(typeof description === "string" ? { description } : {}) };
}

export class StudioEvaluatorStore {
  constructor(private readonly db: SqliteConnection) {
    db.prepare(`CREATE TABLE IF NOT EXISTS studio_evaluators(
      scope_key TEXT NOT NULL DEFAULT '{}',
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      judge_json TEXT NOT NULL,
      judge_key TEXT NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY(scope_key, name, version)
    )`).run();
    const columns = db.prepare("PRAGMA table_info(studio_evaluators)").all();
    if (!columns.some((col) => own(col, "name") === "scope_key")) {
      sqliteTransaction(db, () => {
        db.exec(`
          CREATE TABLE studio_evaluators_scoped(
            scope_key TEXT NOT NULL DEFAULT '{}',
            name TEXT NOT NULL,
            version INTEGER NOT NULL,
            judge_json TEXT NOT NULL,
            judge_key TEXT NOT NULL,
            description TEXT,
            created_at TEXT NOT NULL,
            PRIMARY KEY(scope_key, name, version)
          );
          INSERT INTO studio_evaluators_scoped (scope_key, name, version, judge_json, judge_key, description, created_at)
            SELECT '${UNSTAMPED_DATASET_KEY}', name, version, judge_json, judge_key, description, created_at FROM studio_evaluators;
          DROP TABLE studio_evaluators;
          ALTER TABLE studio_evaluators_scoped RENAME TO studio_evaluators;
        `);
      });
    }
  }
  private latest(scopeKey: string, name: string): Row | undefined {
    return this.db.prepare("SELECT * FROM studio_evaluators WHERE scope_key = ? AND name = ? ORDER BY version DESC LIMIT 1").get(scopeKey, name);
  }
  create(request: StudioEvaluatorCreateRequest, access: StudioDatasetAccess = {}): { created: boolean; evaluator: StudioEvaluatorVersion } {
    const scopeKey = writeScopeKey(access);
    const key = studioEvaluatorJudgeKey(request.judge), description = Object.hasOwn(request, "description") ? request.description ?? null : null;
    return sqliteTransaction(this.db, () => {
      const previous = this.latest(scopeKey, request.name);
      if (previous !== undefined && own(previous, "judge_key") === key && own(previous, "description") === description) {
        return { created: false, evaluator: view(previous) };
      }
      // A version never changes, so one that no run could use is refused before it is kept. One kept earlier is still read.
      const problem = judgeParamsProblem(request.judge);
      if (problem !== undefined) throw new StudioEvaluatorError("invalid_evaluator", `$.judge.params${problem.key === undefined ? "" : `.${problem.key}`}`, problem.message);
      const version = previous === undefined ? 1 : Number(own(previous, "version")) + 1;
      if (!Number.isSafeInteger(version)) throw new StudioEvaluatorError("invalid_evaluator", "$.version", "version exceeds the safe integer range");
      const createdAt = new Date().toISOString();
      this.db.prepare("INSERT INTO studio_evaluators (scope_key, name, version, judge_json, judge_key, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(scopeKey, request.name, version, JSON.stringify(request.judge), key, description, createdAt);
      return { created: true, evaluator: { name: request.name, judge: request.judge, version, createdAt,
        ...(description === null ? {} : { description }) } };
    });
  }
  get(name: string, version?: number, scope?: StudioDatasetScope): StudioEvaluatorVersion {
    const scopeKey = datasetScopeKey(scope);
    const latest = this.latest(scopeKey, name);
    if (latest === undefined) throw missing(name);
    const row = version === undefined ? latest : this.db.prepare("SELECT * FROM studio_evaluators WHERE scope_key = ? AND name = ? AND version = ?").get(scopeKey, name, version);
    if (row === undefined) throw new StudioEvaluatorError("version_not_found", "$.version", `Evaluator ${JSON.stringify(name)} has no version ${version}`);
    return view(row);
  }
  list(limit: number, offset: number, scope?: StudioDatasetScope): StudioEvaluatorList {
    const scopeKey = datasetScopeKey(scope);
    return sqliteTransaction(this.db, () => {
      const count = this.db.prepare("SELECT COUNT(DISTINCT name) AS total FROM studio_evaluators WHERE scope_key = ?").get(scopeKey)!;
      const rows = this.db.prepare("SELECT e.* FROM studio_evaluators e WHERE e.scope_key = ? AND e.version = (SELECT MAX(v.version) FROM studio_evaluators v WHERE v.scope_key = e.scope_key AND v.name = e.name) ORDER BY e.name LIMIT ? OFFSET ?").all(scopeKey, limit, offset);
      return { evaluators: rows.map(view), total: Number(own(count, "total")) };
    });
  }
  delete(name: string, scope?: StudioDatasetScope): number {
    const scopeKey = datasetScopeKey(scope);
    const versions = changes(this.db.prepare("DELETE FROM studio_evaluators WHERE scope_key = ? AND name = ?").run(scopeKey, name));
    if (versions === 0) throw missing(name);
    return versions;
  }
}

const stores = new WeakMap<StudioDevStore, StudioEvaluatorStore>();
export function studioEvaluators(devStore: StudioDevStore): StudioEvaluatorStore {
  let store = stores.get(devStore);
  if (store === undefined) { store = new StudioEvaluatorStore(devStore.sqlite); stores.set(devStore, store); }
  return store;
}
