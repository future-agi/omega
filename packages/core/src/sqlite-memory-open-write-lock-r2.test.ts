import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./index.js";

// SQLite r5 R-1 r2 (lens #16303 R-1): the open of a database that holds the index-dirty marker table and its trigger takes no write lock.
// Another process that holds `BEGIN IMMEDIATE` (a writer mid-transaction) must not make the open wait out the busy timeout and throw
// "database is locked". A database without the table or the trigger is upgraded under `BEGIN IMMEDIATE`, once, when two processes open it
// at the same time. The names are synthetic.

const here = dirname(fileURLToPath(import.meta.url));

/** A process that holds `BEGIN IMMEDIATE` on `file` for `holdMs`, then rolls back; resolves once the lock is held. */
async function holdWriteLock(file: string, holdMs: number): Promise<ChildProcess> {
  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE;");
    process.stdout.write("HELD\\n");
    setTimeout(() => { db.exec("ROLLBACK;"); db.close(); process.exit(0); }, Number(process.argv[2]));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, String(holdMs)], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    let out = "", err = "";
    child.stdout?.on("data", (chunk) => { out += String(chunk); if (out.includes("HELD")) resolve(); });
    child.stderr?.on("data", (chunk) => { err += String(chunk); });
    child.on("exit", (code) => reject(new Error(`the holder exited (${code}) before it held the lock: ${err}`)));
  });
  return child;
}

/** A process that opens the store from the built package, prints BEGIN before its open runs BEGIN IMMEDIATE, and reports how many times the open ran the marker table's CREATE. */
function openInChild(file: string, onBegin: () => void): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const script = `
    import { DatabaseSync } from "node:sqlite";
    const exec = DatabaseSync.prototype.exec;
    let creates = 0;
    DatabaseSync.prototype.exec = function (sql) {
      if (/^\\s*BEGIN IMMEDIATE/.test(String(sql))) process.stdout.write("BEGIN\\n"); // a pipe write is synchronous here: the parent reads it while this call waits on the lock
      if (/CREATE TABLE IF NOT EXISTS omega_memory_fts_dirty/.test(String(sql))) creates += 1;
      return exec.call(this, sql);
    };
    const { SqliteMemoryStore } = await import(process.argv[1]);
    const store = await SqliteMemoryStore.open(process.argv[2], { timeoutMs: 20000 });
    store.close();
    process.stdout.write("CREATES " + creates + "\\n");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, join(here, "..", "dist", "index.js"), file], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  let begun = false;
  child.stdout.on("data", (chunk) => { stdout += String(chunk); if (!begun && stdout.includes("BEGIN")) { begun = true; onBegin(); } });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

async function scratch(prefix: string, run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(join(dir, "mem.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function markerState(file: string): { table: boolean; trigger: boolean; marked: number } {
  const db = new DatabaseSync(file);
  try {
    const has = (type: string, name: string) => db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) !== undefined;
    const table = has("table", "omega_memory_fts_dirty");
    const marked = table ? Number((db.prepare("SELECT count(*) AS n FROM omega_memory_fts_dirty").get() as { n: number }).n) : 0;
    return { table, trigger: has("trigger", "omega_memory_fts_dirty_ad"), marked };
  } finally {
    db.close();
  }
}

const put = (store: SqliteMemoryStore, content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: ["t"], importance: 0.5 });

describe("the open of a SQLite memory store takes no write lock once the index-dirty marker is in place (SQLite r5 R-1 r2)", () => {
  it("opens an upgraded database promptly while another process holds BEGIN IMMEDIATE", { timeout: 60_000 }, async () => {
    await scratch("omega-sqlite-r2-open-lock-", async (file) => {
      const first = await SqliteMemoryStore.open(file);
      await put(first, "Ana note open lock");
      first.close();
      expect(markerState(file)).toMatchObject({ table: true, trigger: true });
      const holder = await holdWriteLock(file, 8_000);
      try {
        const started = performance.now();
        let opened: SqliteMemoryStore | undefined;
        let failure: unknown;
        try {
          opened = await SqliteMemoryStore.open(file);
        } catch (error) {
          failure = error;
        }
        const elapsed = performance.now() - started;
        expect(failure === undefined ? undefined : String(failure), "the open behind a writer").toBeUndefined();
        expect(elapsed, "ms the open waited behind a writer").toBeLessThan(2_000);
        expect((await opened!.list("agent")).map((record) => record.content)).toEqual(["Ana note open lock"]);
        opened!.close();
      } finally {
        holder.kill("SIGKILL");
      }
    });
  });

  it("two processes that open a database without the marker table at once upgrade it once, and the marker is set", { timeout: 90_000 }, async () => {
    await scratch("omega-sqlite-r2-open-upgrade-", async (file) => {
      const first = await SqliteMemoryStore.open(file);
      await put(first, "Ana note upgrade");
      first.close();
      const raw = new DatabaseSync(file);
      raw.exec("DROP TRIGGER omega_memory_fts_dirty_ad; DROP TABLE omega_memory_fts_dirty;"); // as a version before the marker wrote it
      raw.close();
      expect(markerState(file)).toEqual({ table: false, trigger: false, marked: 0 });
      // A writer holds the lock until both openers have found the table missing and reached BEGIN IMMEDIATE, so both wait on it at once.
      const holder = new DatabaseSync(file);
      holder.exec("BEGIN IMMEDIATE;");
      let held = true, waiting = 0;
      const release = () => { if (held) { held = false; holder.exec("ROLLBACK;"); holder.close(); } };
      try {
        const results = await Promise.all([openInChild(file, () => { waiting += 1; if (waiting === 2) release(); }), openInChild(file, () => { waiting += 1; if (waiting === 2) release(); })]);
        for (const result of results) expect(result.code, result.stderr).toBe(0);
        expect(waiting, "openers that reached BEGIN IMMEDIATE while the writer held the lock").toBe(2);
        const creates = results.map((result) => Number(/CREATES (\d+)/.exec(result.stdout)?.[1] ?? Number.NaN));
        expect(creates.reduce((sum, n) => sum + n, 0), `CREATE runs per opener: ${JSON.stringify(creates)}`).toBe(1);
      } finally {
        release();
      }
      expect(markerState(file)).toEqual({ table: true, trigger: true, marked: 1 });
    });
  });
});
