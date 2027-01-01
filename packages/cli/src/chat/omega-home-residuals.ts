import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os, { homedir } from "node:os";
import path from "node:path";

const MAX_FILES = 4096;
const MAX_BYTES = 4 * 1024 * 1024;
const SOCIETY_RUN_STORE_FILE = "society-runs.sqlite";
const requireNodeBuiltin = createRequire(import.meta.url);

interface SqliteStatementLike {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

function openSqlite(file: string, readonly: boolean): SqliteDatabaseLike {
  const { DatabaseSync } = requireNodeBuiltin("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options?: { timeout?: number; defensive?: boolean; readOnly?: boolean },
    ) => SqliteDatabaseLike;
  };
  return new DatabaseSync(
    file,
    readonly ? { readOnly: true, timeout: 5_000 } : { timeout: 5_000, defensive: true },
  );
}

function omegaHomeDir(env: NodeJS.ProcessEnv): string {
  const override = env["OMEGA_HOME"]?.trim();
  if (override && override.length > 0) return path.resolve(override);
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || homedir();
  return path.join(home || os.tmpdir(), ".omega");
}

function valueContainsFacts(value: unknown, facts: readonly string[]): boolean {
  if (typeof value === "string") return facts.some((fact) => value.includes(fact));
  if (Array.isArray(value)) return value.some((item) => valueContainsFacts(item, facts));
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((field) => valueContainsFacts(field, facts));
  }
  return false;
}

function rowMatchesFacts(payloadJson: string, facts: readonly string[]): boolean {
  if (facts.some((fact) => payloadJson.includes(fact))) return true;
  try {
    return valueContainsFacts(JSON.parse(payloadJson) as unknown, facts);
  } catch {
    return false;
  }
}

/**
 * Erase matching society runs from `OMEGA_HOME/society-runs.sqlite` and vacuum + checkpoint WAL
 * so deleted text does not remain on freed pages or in WAL sidecar files.
 */
export function eraseSocietyRuns(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly facts: readonly string[];
}): { readonly erased: number; readonly failed?: string } {
  const facts = [...new Set(input.facts.filter((fact) => fact.length > 0))];
  if (facts.length === 0) return { erased: 0 };
  const store = path.join(omegaHomeDir(input.env), SOCIETY_RUN_STORE_FILE);
  let stat;
  try {
    stat = lstatSync(store);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { erased: 0 };
    return { erased: 0, failed: error instanceof Error ? error.message : String(error) };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { erased: 0, failed: `${SOCIETY_RUN_STORE_FILE} is not a regular file` };
  }
  for (const suffix of ["-wal", "-journal"]) {
    try {
      if (lstatSync(`${store}${suffix}`).isSymbolicLink()) {
        return { erased: 0, failed: `${SOCIETY_RUN_STORE_FILE}${suffix} is a symlink` };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { erased: 0, failed: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  let db: SqliteDatabaseLike | undefined;
  try {
    db = openSqlite(store, false);
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'omega_durable_runs'")
      .get();
    if (hasTable === undefined) return { erased: 0 };
    const rows = db.prepare("SELECT id, payload_json FROM omega_durable_runs").all() as Array<{
      id?: unknown;
      payload_json?: unknown;
    }>;
    const matchedIds = rows.flatMap((row) =>
      typeof row.id === "string" &&
      typeof row.payload_json === "string" &&
      rowMatchesFacts(row.payload_json, facts)
        ? [row.id]
        : [],
    );
    if (matchedIds.length === 0) return { erased: 0 };
    db.exec("PRAGMA secure_delete = ON;");
    db.exec("BEGIN IMMEDIATE;");
    try {
      const del = db.prepare("DELETE FROM omega_durable_runs WHERE id = ?");
      for (const id of matchedIds) del.run(id);
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors if transaction already closed.
      }
      throw error;
    }
    db.exec("VACUUM;");
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Ignore if WAL is inactive.
    }
    return { erased: matchedIds.length };
  } catch (error) {
    return { erased: 0, failed: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Stores added by the handoff, gateway, and society-run lanes are outside trajectory erasure.
 * This scanner is deliberately fail-closed: links, unreadable entries and files
 * over the bounded read size are reported as residuals rather than verified away.
 */
export function omegaHomeResiduals(input: {
  readonly workspaceRoot?: string;
  readonly storePath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly facts: readonly string[];
}): readonly string[] {
  const facts = [...new Set(input.facts.filter((fact) => fact.length > 0))];
  if (facts.length === 0) return [];
  const out = new Set<string>();
  const workspace = input.workspaceRoot ?? projectFromStore(input.storePath);
  if (workspace !== undefined) {
    const attachments = path.join(workspace, ".omega", "handoff-attachments");
    if (containsFactsInTree(attachments, facts)) out.add(".omega/handoff-attachments");
  }
  const home = omegaHomeDir(input.env);
  const replies = path.join(home, "gateway-replies.json");
  if (containsFactsInFile(replies, facts)) out.add("OMEGA_HOME/gateway-replies.json");
  const societyRuns = path.join(home, SOCIETY_RUN_STORE_FILE);
  if (containsFactsInSocietyRuns(societyRuns, facts))
    out.add(`OMEGA_HOME/${SOCIETY_RUN_STORE_FILE}`);
  return [...out];
}

function projectFromStore(storePath: string | undefined): string | undefined {
  if (storePath === undefined) return undefined;
  const folder = path.dirname(path.resolve(storePath));
  return path.basename(folder) === ".omega" ? path.dirname(folder) : undefined;
}

function containsFactsInTree(root: string, facts: readonly string[]): boolean {
  const seen = { count: 0 };
  return visit(root, facts, seen);
}

function visit(file: string, facts: readonly string[], seen: { count: number }): boolean {
  if (seen.count >= MAX_FILES) return true;
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (stat.isSymbolicLink()) return true;
  if (stat.isFile()) {
    seen.count += 1;
    return containsFactsInFile(file, facts);
  }
  if (!stat.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(file, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (visit(path.join(file, entry.name), facts, seen)) return true;
  }
  return false;
}

/** `true` means a match or an uncertainty; missing files are clear. */
function containsFactsInFile(file: string, facts: readonly string[]): boolean {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_BYTES) return true;
  try {
    const text = readFileSync(file, "utf8");
    return facts.some((fact) => text.includes(fact));
  } catch {
    return true;
  }
}

function containsFactsInBinaryFile(file: string, facts: readonly string[]): boolean {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_BYTES) return true;
  try {
    const bytes = readFileSync(file);
    return facts.some((fact) => bytes.includes(Buffer.from(fact, "utf8")));
  } catch {
    return true;
  }
}

function containsFactsInSocietyRuns(store: string, facts: readonly string[]): boolean {
  if (containsFactsInBinaryFile(store, facts)) return true;
  for (const suffix of ["-wal", "-journal"]) {
    if (containsFactsInBinaryFile(`${store}${suffix}`, facts)) return true;
  }
  let stat;
  try {
    stat = lstatSync(store);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (!stat.isFile()) return true;
  let db: SqliteDatabaseLike | undefined;
  try {
    db = openSqlite(store, true);
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'omega_durable_runs'")
      .get();
    if (hasTable === undefined) return false;
    const rows = db.prepare("SELECT payload_json FROM omega_durable_runs").all() as Array<{
      payload_json?: unknown;
    }>;
    return rows.some(
      (row) => typeof row.payload_json === "string" && rowMatchesFacts(row.payload_json, facts),
    );
  } catch {
    return true;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}
